# Fusion Live Monitor

Copilot Fusion が現在のセッションで選択した実行パターン、各フェーズのモデルと状態を表示する Canvas です。非公式の個人プロジェクトで、GitHub / Microsoft とは関係ありません。

現時点では合成イベントを使ったテストで検証しています。公開版を実際の Fusion セッションで動かす検証と `install_extension` での導入検証は未完了です。

## インストールと起動

1. Canvas 拡張と `install_extension` が利用できる GitHub Copilot App のセッションで、次のように依頼します。

   > `https://github.com/aktsmm/copilot-app-extensions/tree/main/.github/extensions/copilot-fusion-live-monitor` を user スコープにインストールして

2. 拡張を再読み込みし、「Fusion Live Monitor を開いて」と依頼します。
3. 同じセッションのモデル選択で Copilot Fusion を選び、メッセージを送信します。

このリポジトリをワークスペースとして開いている場合は、対応ホストが `.github/extensions/` を読み込むと、インストールせずに利用できます。User スコープは Copilot home を共有する対応ホストから利用できますが、各ホストの拡張機能・Canvas のサポート状況によって異なります。プラグインやマーケットプレイスへの登録は含みません。

## 表示内容

- Single / Cascade / Critique の実行パターン、予定・実行中・完了したフェーズ、モデルと状態
- 並列 Critic、同時に動作するサブエージェントのターン、使用量・経過時間と fallback 情報
- 現在のセッションで取得できた最近の履歴。過去のイベントを取得できない場合は画面に警告を表示

Canvas を初めて開くと拡張が起動し、取得可能なセッション履歴を読み込んでからライブ更新します。起動前の一時イベントは復元できません。途中経過や終了状態を確認できない場合は「状態未確認」と表示します。Copilot Fusion のイベントは experimental であり、ホストやバージョンにより利用できない場合があります。

エージェントから `get_status` で状態を取得でき、`clear_history` で表示履歴を消去できます。実行中と確認できるターンは保持し、状態未確認の履歴は消去対象です。消去は表示上の操作であり、再読み込み時にはセッションの元履歴から再表示される場合があります。

## プライバシー

表示状態は拡張プロセス内のメモリに保持し、履歴用ファイルは作成しません。プロンプト・応答本文、判定内容、プロバイダーの詳細エラーは表示状態に取り込みません。一方、モデル名、実行パターン、フェーズ、使用量、ルール名、サブエージェント ID などのメタデータは含まれます。

画面と状態配信は `127.0.0.1` のランダムポートで動作します。外部ネットワークへ公開しませんが、ローカル接続自体には認証がないため、同じマシン上の他のプロセスからメタデータを読まれる可能性があります。共有端末や機密性の高い環境では利用可否を判断してください。

## 開発・検証

Node.js 22 以降で、拡張フォルダから実行します。

```powershell
node --check extension.mjs
node --test 'test/*.test.mjs'
```

Canvas の仕組みについては [GitHub の Canvas 拡張ドキュメント](https://docs.github.com/en/enterprise-cloud@latest/copilot/how-tos/github-copilot-app/working-with-canvas-extensions) を参照してください。

## ライセンス

このフォルダのコードと文書は [Apache License 2.0](LICENSE) です。Copyright 2026 aktsmm。
