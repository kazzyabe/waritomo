const assetPath = "/receipt-ocr-assets/v1/";
const totalLabel = /^(?:合計(?:金額)?|お?支払(?:い)?(?:合計|金額|額)|領収金額|総合計|税込合計)[:：]?/;
const paymentLabel = /^(?:ご利用(?:金)?額|クレジッ[トド]|auPAY)[:：]?/i;
// These lookalikes occur on worn receipts. Require a currency marker for them.
const smudgedTotalLabel = /^(?:[合含]言(?:十)?|言十)[:：]?/;
const yenAmount = /^(?<currency>[¥￥\\Y]+)?(?<digits>\d{1,3}(?:[,.]+\d{3})+|\d+)(?<yen>円)?[|。]?$/;

function readYen(value, requireMarker) {
  const match = value.match(yenAmount);
  if (!match) return null;
  const { currency, digits, yen } = match.groups;
  if (requireMarker && !currency && !yen) return null;
  const amount = Number(digits.replace(/[,.]/g, ""));
  return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
}

export function findReceiptAmount(text) {
  const lines = text.normalize("NFKC").split(/\r?\n/).map((line) => line.replace(/\s/g, "")).filter(Boolean);
  const totals = new Set();
  const payments = new Set();
  const smudgedTotals = new Set();

  for (const [index, line] of lines.entries()) {
    const total = line.match(totalLabel);
    const payment = line.match(paymentLabel);
    const smudgedTotal = line.match(smudgedTotalLabel);
    const label = total ?? payment ?? smudgedTotal;
    if (!label) continue;
    const tail = line.slice(label[0].length);
    const amount = readYen(tail || lines[index + 1] || "", Boolean(smudgedTotal) || !tail);
    if (amount === null) continue;
    const candidates = total ? totals : payment ? payments : smudgedTotals;
    candidates.add(amount);
  }

  const candidates = totals.size ? totals : new Set([...payments, ...smudgedTotals]);
  return {
    amount: candidates.size === 1 ? [...candidates][0] : null,
    ambiguous: candidates.size > 1,
  };
}

function drawRegion(image, widthRatio, heightRatio) {
  const sourceWidth = Math.round(image.naturalWidth * widthRatio);
  const sourceHeight = Math.round(image.naturalHeight * heightRatio);
  const scale = Math.min(1, 1600 / Math.max(sourceWidth, sourceHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(sourceWidth * scale));
  canvas.height = Math.max(1, Math.round(sourceHeight * scale));
  const context = canvas.getContext("2d", { alpha: false });
  context.drawImage(image,
    Math.round((image.naturalWidth - sourceWidth) / 2), Math.round((image.naturalHeight - sourceHeight) / 2),
    sourceWidth, sourceHeight, 0, 0, canvas.width, canvas.height);
  return canvas;
}

export async function scanReceipt(file, signal) {
  signal.throwIfAborted();
  const imageUrl = URL.createObjectURL(file);
  const image = new Image();
  let worker;
  let canvas;
  let finished = false;
  let rejectScan;
  const interrupted = new Promise((_, reject) => { rejectScan = reject; });
  const abort = () => rejectScan(signal.reason);
  const timer = setTimeout(() => rejectScan(new Error("Receipt OCR timed out")), 30000);
  signal.addEventListener("abort", abort, { once: true });

  async function recognize() {
    image.src = imageUrl;
    await image.decode();
    if (finished) return null;
    const { default: Tesseract } = await import(assetPath + "tesseract.esm.min.js");
    if (finished) return null;
    const baseUrl = new URL(assetPath, window.location.href).href;
    worker = await Tesseract.createWorker("jpn", Tesseract.OEM.LSTM_ONLY, {
      workerPath: baseUrl + "worker.min.js",
      corePath: baseUrl,
      langPath: baseUrl,
      workerBlobURL: false,
      errorHandler: rejectScan,
    });
    if (finished) {
      await worker.terminate();
      return null;
    }
    await worker.setParameters({
      tessedit_pageseg_mode: Tesseract.PSM.SINGLE_BLOCK,
      user_defined_dpi: "150",
    });
    // Start near the center, where the receipt is usually framed. Reading the
    // rest of the photo is slower, especially with text in the background.
    // Keep the whole photo as a fallback for off-center receipts.
    for (const [width, height] of [[0.50, 0.26], [0.50, 0.55], [1, 1]]) {
      canvas = drawRegion(image, width, height);
      try {
        const { data } = await worker.recognize(canvas);
        const result = findReceiptAmount(data.text);
        if (result.amount !== null || result.ambiguous) return result.amount;
      } finally {
        if (canvas) {
          canvas.width = 0;
          canvas = undefined;
        }
      }
    }
    return null;
  }

  try {
    return await Promise.race([recognize(), interrupted]);
  } finally {
    finished = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    URL.revokeObjectURL(imageUrl);
    if (canvas) {
      canvas.width = 0;
      canvas = undefined;
    }
    await worker?.terminate();
  }
}
