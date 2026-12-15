# ADR（Architecture Decision Records）

決定を変えるときは新しい番号の ADR を書き、古い ADR の状態を「置き換え: NNNN」にします。

- [0001 暗号化の単位：保管庫全体を 1 つの鍵で](0001-whole-vault-encryption.md)
- [0002 保存先：storage.local と storage.session](0002-storage-areas.md)
- [0003 プラットフォームの共有：Desktop は同じコードをサブモジュールで使う](0003-shared-code-with-desktop.md)
- [0004 鍵に触れない項目操作（vault-items.js の分離）](0004-keyless-item-operations.md)
- [0005 直列書き込みと鍵世代](0005-serial-writes-and-key-generation.md)
- [0006 整形ツールを入れず、空白の衛生だけを検査する](0006-no-reformatting-tool.md)
- [0007 Desktop 向けの公開 API を明文化する](0007-public-api-for-desktop.md)
- [0008 ロックと自動ロック](0008-locking.md)
- [0009 メッセージ（IPC）と送り手の確認](0009-messaging-ipc.md)
