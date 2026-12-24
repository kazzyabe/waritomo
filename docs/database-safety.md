# ワリトモのデータ保全と移行

この変更を取り込むだけではメンテナンスや日次ジョブは始まらない。通常のデプロイでは `MAINTENANCE_MODE=false` のままにする。既存の Cloud SQL 標準バックアップは継続する。

## 毎日のバックアップ

[初期設定スクリプト](../ops/backup/setup.sh) は東京リージョンに専用の非公開バケット、実行用と起動用のサービスアカウント、Cloud Run Job、失敗通知、Cloud Scheduler を作る。初回実行が成功してから毎日 04:15（日本時間）の起動を登録する。実行前に費用、保管先、通知先を確認する。既存のジョブやバケットとの名前の衝突を避ける。

1. 本番DBを読む専用ユーザーを用意する。接続、public スキーマの利用、全対象テーブルの SELECT を許可する。行単位の制限で一部しか読めないユーザーは使わない。URL を Secret Manager に保存する。Cloud SQL はソケット接続、Neon は [直接接続用ホスト](https://neon.com/docs/import/migrate-from-postgres) を使う。Neon の URL は `sslmode=verify-full` を指定する。URL 本体を手順書、Git、コマンド引数、ログに残さない。
2. 既存の検証済み Monitoring 通知チャンネル、シークレット名と数値バージョン、未使用のバケット名を下記の環境変数に設定する。実行者にはビルド、ジョブ作成、IAM 設定などの管理権限が必要。初回は API の有効化と IAM の反映を伴う。

```sh
export PROJECT_ID=walica-next
export BACKUP_SOURCE=cloudsql
export CLOUD_SQL_CONNECTION_NAME=walica-next:asia-northeast1:waritomo-db
export BACKUP_BUCKET='<新規の専用バケット名>'
export BACKUP_SECRET='<読み取り専用URLのシークレット名>'
export SECRET_VERSION='<数値バージョン>'
export NOTIFICATION_CHANNEL='projects/walica-next/notificationChannels/<ID>'
bash ops/backup/setup.sh install
```

3. Job の終了コード 0、ログの `verified:true`、同じ名前のオブジェクト、翌日の自動実行を確認する。実行失敗と Scheduler のエラーは [ログベースの通知](../ops/backup/alerts.json) で検出する。起動自体が無い場合は検出できないため、最終成功時刻も点検する。Cloud SQL 停止中は取得できない。初期リソースと通知設定が揃い、スケジュール未登録の段階で失敗した場合は原因を直して `bash ops/backup/setup.sh resume` を実行する。
4. 既存ジョブの更新には `bash ops/backup/setup.sh deploy` を使う。Neon 切り替え時は `BACKUP_SOURCE=neon`、新しい専用シークレットとバージョンに変え、Cloud SQL 接続が外れたことと初回成功を確認する。不要になった旧シークレットの参照権限と Cloud SQL Client 権限を回収する。

バックアップは PostgreSQL 16 の [pg_dump](https://www.postgresql.org/docs/16/app-pgdump.html) で public スキーマを保存する。ロール、権限、外部サービスの設定は含まない。エクスポートしたスナップショットを読み続け、毎回別の一時クラスタに [pg_restore](https://www.postgresql.org/docs/16/app-pgrestore.html) して下記の照合を行う。ジョブの作業領域はメモリを消費するので、DB が大きくなったら 1 GiB の上限と 20 分の制限を見直す。

照合に成功したファイルだけを HTTPS で送信し、受信側チェックサムを照合する。[保存時の暗号化](https://docs.cloud.google.com/storage/docs/encryption/default-keys)は Google 管理鍵を使う。ジョブには専用バケットの [Object Creator](https://docs.cloud.google.com/storage/docs/access-control/iam-roles) のみを付与し、同名の上書きを禁止する。復旧担当には別途読み取り権限が必要。[ライフサイクル](https://docs.cloud.google.com/storage/docs/lifecycle) で作成から14日後に削除対象になり、削除は非同期。専用バケットのソフトデリートは無効。日次取得だけでは最後の取得後の書き込みは復旧できない。

## 手動取得と全件照合

Node.js 22 以降、`npm ci`、PostgreSQL 16 の `pg_dump`、`pg_restore`、`initdb`、`pg_ctl` を PATH に用意し、一般ユーザーで実行する。接続元の `DATABASE_URL` は安全に環境変数へ渡す。手元の Cloud SQL Auth Proxy 経由ならローカルの接続先を使い `CLOUD_SQL_CONNECTION_NAME` を外す。リモートのダンプには必要に応じて `PGSSLROOTCERT` に CA バンドルのパスを設定する。

```sh
# 暗号化された作業領域に本人専用の空ディレクトリを用意する
umask 077
unset BACKUP_BUCKET
export BACKUP_DIR="$(mktemp -d "$HOME/waritomo-backup.XXXXXXXX")"
npm run db:backup

# 照合先の直接接続 URL を TARGET_DATABASE_URL に安全に設定してから実行
npm run db:compare
```

ローカルの .dump 自体は平文相当の機密ファイル。自動削除はない。管理下の暗号化ストレージに限定し、利用後は手元のコピーを片付ける。

照合は両DBをそれぞれ読み取り専用の固定スナップショットで読む。現行の7テーブルと旧版で作られた `audit_events`（存在する場合）の列定義・制約、行数、主キー順に全列を含めた SHA-256、非アーカイブの全グループの残高と精算内訳を確認する。非表示の支出、アーカイブ、招待トークン、支払確認も行比較に含む。行やハッシュ値は出力しない。同一DB、空の移行元、対象テーブルの過不足、差異、計算エラーは失敗。両DBが同じ時刻である保証はないため、最終判定には次の停止手順が必要。

## 移行当日の停止と再開

1. 本番データの保存先とプライバシーポリシーを事前確認する。テストデータで復元を練習し、旧リビジョン名、接続設定、退避先、切り戻し判断者を記録する。バックアップを取得しておく。
2. このコードを含むイメージで `MAINTENANCE_MODE=true`、`DB_AUTO_MIGRATE=false` のリビジョンを作り、100% を明示的に割り当てる。タグ経由の旧版、他の書き込み処理も止める。GET /api/health だけが `maintenance:true` を返し、アプリ画面と他の API が 503 になることを各入口で確認する。[Cloud Run の切り替え](https://docs.cloud.google.com/run/docs/rollouts-rollbacks-traffic-migration)では処理中のリクエストが残るため、旧版の処理終了まで待つ。
3. 移行元に専用の対話式 psql で接続する。リポジトリのルートから `\i ops/backup/freeze.sql` を実行して PID が返ることを確認する。[SHARE ロック](https://www.postgresql.org/docs/16/explicit-locking.html)を保持したまま別の端末で最終取得・復元・照合する。失敗、接続切断、ロック待ちの書き込みを検知した場合は切り替えを中止し、原因を解消して最終取得からやり直す。
4. 凍結後に `npm run db:backup` で新規取得する。復元先は空の専用DBに限定する。接続先のホストとDB名を確認する。下記は libpq の接続変数を移行先専用に設定した別端末でのみ実行する。シェルの `PGDATABASE` を必ず指定し、`DUMP` には今取得した検証済みファイルの絶対パスを指定する。既存の public スキーマは保持する。

```bash
set -euo pipefail
umask 077
: "${PGHOST:?}" "${PGUSER:?}" "${PGDATABASE:?}" "${DUMP:?}"
export PGSSLMODE=verify-full
test "$(psql -XAt -v ON_ERROR_STOP=1 -c "select count(*) from pg_class where relnamespace='public'::regnamespace")" = 0
pg_restore --list "$DUMP" | sed -E '/^[0-9]+; [0-9]+ [0-9]+ (SCHEMA - public|COMMENT - SCHEMA public) /d' > "$DUMP.list"
pg_restore --use-list "$DUMP.list" --single-transaction --exit-on-error \
  --no-owner --no-privileges --dbname="$PGDATABASE" "$DUMP"
```

5. 元の端末の `DATABASE_URL` と移行先の `TARGET_DATABASE_URL` で `npm run db:compare` を実行する。終了コード 0 かつ全項目一致まで公開しない。Neon 接続のリビジョンからは `CLOUD_SQL_CONNECTION_NAME` と Cloud SQL マウントを外す。セッション秘密鍵と LINE 設定は維持し、接続と移行後のバックアップも確認する。
6. 旧DBへの書き込み経路と待機中の更新がないこと、ロック保持を再確認する。新DBを使う通常版だけに 100% を割り当てる。旧DBを隔離し、専用 psql の `ROLLBACK;` でロックを解放する。旧DBは削除せず14日間保持する。
7. **新DBへの最初の書き込み前**なら、失敗時は新DBへのアクセスを止め、ロックを解放し、旧版を再開できる。**新DBへの書き込み後**はログインによる更新も含め、単純に旧版へ戻さない。両側を停止して退避し、新DB側の更新を含む復旧先を作成・再照合してから再開する。

## 自動テスト

`WARITOMO_SAFETY_TEST_DATABASE_URL` にローカルの使い捨て PostgreSQL の CREATEDB 権限付き URL を設定し、上記の PostgreSQL ツールを PATH に置いて `npm test` を実行する。テスト専用にランダム名のDBを2つ作成し、終了時にその2つだけを削除する。既存のグループ操作テストは別途 `WARITOMO_TEST_DATABASE_URL` が必要。
