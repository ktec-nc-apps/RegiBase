# Changelog

All notable changes to RegiBase.

## 0.26.6 — 2026-12-27

A menu button on a smartphone, photos for the AI assistant, and a better screen on a tablet. Nothing changes on a computer. (スマートフォンのメニューのボタン、AI アシスタントへの写真、タブレットの画面の改良です。パソコンの画面は、何も変わりません。)

### Added
- On a smartphone or tablet, each category and collection in the list at the left has a ⋯ button. It opens the menu that a long press opens; an iPhone and an iPad had no way to it. (スマートフォンやタブレットの左の一覧で、カテゴリとコレクションに「⋯」ボタンを付けました。長押しと同じメニューが開きます。iPhone と iPad では、これまでこのメニューを開けませんでした。)
- On a smartphone or tablet, the AI assistant has a button to choose photos, up to four at a time. (スマートフォンやタブレットでは、AI アシスタントに写真を選ぶボタンが出ます。一度に 4 枚まで送れます。)

### Fixed
- On a tablet, "New record" can be pressed. It was off the right edge of the screen, or under the AI assistant. (タブレットで、「＋ 新規レコード」を押せます。これまでは、画面の右にはみ出すか、AI アシスタントの下に隠れていました。)
- On a tablet held upright, the AI assistant opens under the records. It left almost no room for them. (縦向きのタブレットでは、AI アシスタントがレコードの下に開きます。これまでは、レコードがほとんど見えなくなっていました。)
- On a tablet held sideways, the AI assistant takes no more than half of the room beside the list. (横向きのタブレットでは、AI アシスタントの幅を、左の一覧を除いた画面の半分までにしました。)
- On a tablet, the notes view shows the name and all the buttons of the open record. (タブレットのノート表示で、開いたレコードの名前とボタンがすべて見えます。)

## 0.26.5 — 2026-12-26

The order can be changed on a smartphone without dragging. Nothing changes on a computer's full-size window. (スマートフォンで、ドラッグしなくても並べ替えができるようになりました。パソコンの通常の画面は変わりません。)

### Added
- "Edit collection" and the order of the records have ▲ and ▼ buttons on each row. The button stays under the finger, so it can be pressed again and again. (「コレクション編集」と「レコードの登録順を編集」の各行に、▲▼ ボタンを付けました。押しても指の下からボタンが動かないので、続けて押せます。)
- The long-press menu of a category or a collection has "Move up" and "Move down". (カテゴリやコレクションを長押しすると出るメニューに、「上へ移動」「下へ移動」を加えました。)

### Fixed
- The AI assistant no longer speaks of Ctrl+V and dragging on a smartphone or tablet. (スマートフォンやタブレットでは、AI アシスタントに Ctrl+V とドラッグの案内を表示しません。)

## 0.26.4 — 2026-12-26

RegiBase on a smartphone: easier to read and to use, upright and on its side. Nothing changes on a computer's full-size window. (スマートフォンの画面を、縦向きでも横向きでも見やすく、使いやすくしました。パソコンの通常の大きさの画面は変わりません。)

### Improved
- A record's Delete button is on the screen again, and so are all the others. It was off the left edge and could not be pressed. (レコードの詳細画面で、「削除」を含む全てのボタンが見えます。これまで、「削除」は画面の外にあり、押せませんでした。)
- More records on the screen: the bar above them takes two rows instead of up to five. "Edit collection" and "Collection settings" are in the ⋯ menu. (一度に見えるレコードが増えました。上のバーは、最大 5 段から 2 段になりました。「コレクション編集」と「コレクション設定」は「⋯」のメニューにあります。)
- Notes view: the list and the note are shown one at a time, with a button to go back. A note stood one letter to a line. (ノート表示では、一覧とノートを 1 つずつ表示し、「← 戻る」で一覧に戻ります。これまでは、ノートが 1 行に 1 文字ずつ表示されていました。)
- The table stays in view while you search or sort. (検索や並べ替えの間も、表が見えます。)
- Cards, dialogs, the import table and the photo editor fit the screen. (カード、ダイアログ、取り込みの対応表、写真の切り抜きが画面に収まります。)
- On its side, the list of collections opens with ☰, and the records have the width of the screen. (横向きでは、コレクションの一覧を ☰ で開き、レコードを画面の幅いっぱいに表示します。)
- The empty start page has the button for a new collection. Another collection opens at its first record. (コレクションがまだないときの画面に、「新規コレクション」のボタンを表示します。別のコレクションを開いたときは、先頭から表示します。)
- Buttons are larger, and an iPhone no longer enlarges the page when a field is touched. (ボタンを押しやすい大きさにしました。iPhone で入力欄に触れても、画面が勝手に拡大しません。)

## 0.26.3 — 2026-12-25

Fixes from a review of the whole app: values that were lost or changed without a word. Please update. (アプリ全体の点検で見つかった、値が黙って消える・変わる不具合を直しました。更新してください。)

### Fixed
- Security fixes. (セキュリティの修正。)
- When another record is opened while a password is still being decrypted or a file is still being uploaded, neither ends up in that other record. (パスワードの復号中やファイルのアップロード中に別のレコードを開いても、そちらのレコードに入らないようにしました。)
- Changing the type of a secret field no longer empties it. When the server does not accept a change of the fields, the records stay as they were. (秘密の項目の種類を変えても、値が消えないようにしました。項目の変更をサーバーが受け付けなかったときは、レコードも元のまま残ります。)
- Undo after a deletion: the steps before it can be undone too, no record comes back twice, and the dates of creation are kept. (削除を元に戻した後、その前の操作も続けて元に戻せます。レコードが二重に戻ることはなく、作成日時も残ります。)
- Deleting a collection with its folder leaves the attachments of other collections in that folder alone. (コレクションをフォルダーごと削除しても、同じフォルダーを使うほかのコレクションの添付ファイルは残ります。)
- CSV: values that begin with + or -, spaces around a password, long numbers and quotation marks are the same after exporting and importing again. (CSV で書き出して取り込み直しても、+ や - で始まる値、パスワードの前後の空白、桁数の多い数字、引用符が変わらないようにしました。)
- Tables: months and decimals are passed on correctly in both directions. Links, people, dates, long texts and fields with several choices come in as what they are; a link used to come in as internal text. (Tables との受け渡しで、年月と小数が正しく渡るようにしました。Tables からの取り込みでは、リンク・人・日付・長い文章・複数選択の列が、それぞれに合った種類の項目に入ります。これまで、リンクは内部の文字のまま入っていました。)
- KeePass and other password managers: passwords with quotation marks, entries with several fields of the same name, and entries without a title are taken over completely. (KeePass などからの取り込みと同期で、引用符を含むパスワード、同じ名前の項目が複数ある記録、題名のない記録を、正しく扱うようにしました。)
- Adding a backup to the present data brings back records that differ only in their photo, and a backup larger than 64 MB can be restored. (バックアップを今のデータに追加するとき、写真だけが違うレコードもすべて戻ります。64 MB を超えるバックアップも復元できます。)
- Number fields keep numbers of 16 digits and more as they are typed. (数値の項目に 16 桁以上の数字を入力しても、末尾の桁が変わらないようにしました。)
- Replace: characters such as $& are put in as they are, and values stored as numbers are found too. ($& などの文字も、入力したとおりに置換します。数値として保存された値も置換の対象になります。)
- The AI searches long texts to the end and does not write a shortened text back. One shared collection that is closed no longer stops the whole search. (AI は長い文章を最後まで検索し、途中で切れた文章を書き戻しません。閉じている共有コレクションが 1 つあっても、検索全体は止まりません。)
- `occ` commands print every value exactly as it is stored. (`occ` コマンドは、値を保存されているとおりに出力します。)
- Contacts: a birthday without a year is no longer imported as 1604. (連絡先の取り込みで、生年のない誕生日が 1604 年にならないようにしました。)

## 0.26.2 — 2026-12-23

Fixes, among them for the master key and for undo. Please update. (マスターキーと「元に戻す」を含む、不具合の修正です。更新してください。)

### Fixed
- Security fixes. (セキュリティの修正。)
- Setting, changing or removing the master key rewrites every secret value at once, in the records, the versions and the history, or nothing at all. If something was saved in the meantime, it stops and asks you to try again. (マスターキーの設定・変更・解除では、レコード・バージョン・履歴にある秘密の値を、まとめて書き換えます。途中で失敗したときは、何も変わりません。その間にほかの保存があったときは、中止して知らせます。)
- A page that still has an old key can no longer save a value nobody can open: it asks you to reload, and what you typed stays. (古いキーを持ったままの画面からは、開けなくなる値を保存できません。再読み込みを案内し、入力した内容は残します。)
- Undo is done completely or not at all, and it no longer overwrites what somebody else changed afterwards: it tells you how many records were left as they are. (「元に戻す」は、途中で失敗したら何も変えません。後からほかの人が変えた内容は上書きせず、そのまま残した件数を知らせます。)
- Restoring a version no longer removes a record that was moved elsewhere and edited there. (バージョンを戻しても、別のコレクションへ移してから編集したレコードは消えません。)
- Moving or copying no longer puts secret values into a memo; you are asked before any would be lost. (移動・コピーで、秘密の値がメモに混ざらないようにしました。失われる値があるときは、先に確認します。)
- A duplicate of a secret collection is secret too. (シークレットコレクションの複製も、シークレットになります。)
- Changes by the AI: fields whose name is a number keep their values, and multiple choices are stored as the page stores them. (AI による変更で、名前が数字だけの項目の値が消えないようにしました。複数選択の値も、画面と同じ形で保存します。)
- Exporting to JSON and importing again keeps the choices and "required". Importing files with numeric names works. (JSON で書き出して取り込み直しても、選択肢と「必須」の設定が残ります。名前が数字だけの項目も取り込めます。)
- Editing the fields, and updating from KeePass, no longer overwrite what somebody else saved in the meantime. (項目の設定変更と KeePass からの更新で、ほかの人の保存を上書きしないようにしました。)
- The history list loads faster. (履歴の一覧を速く読み込みます。)

### Added
- `occ regibase:master check --user=UID` counts secret values that are not encrypted or that the key does not open. It shows no values and changes nothing. (`occ regibase:master check --user=UID`：暗号化されていない値や、今のキーで開けない値の件数を調べます。値は表示せず、何も変えません。)

## 0.26.1 — 2026-12-22

Fixes. Please update. (不具合の修正です。更新してください。)

### Fixed
- Saving the settings no longer deletes operation history. (設定を保存しても、操作履歴が消えないようにしました。)
- Setting, changing or removing the master key now also covers large (compressed) history entries. (マスターキーの変更が、圧縮して保存した履歴にも反映されます。)
- Attachments now go with records that are moved or copied to another collection. (レコードを移動・コピーすると、添付ファイルも移動・複製されます。)
- A required field that holds values can be deleted again. (値のある必須項目を削除できます。)
- Restoring a backup or undoing a deletion keeps the category, sort order, dates and shares. (復元や削除の取り消しで、カテゴリ・並び順・日時・共有が戻ります。)
- A duplicate of a collection in a secret category stays in that category. (シークレットカテゴリのコレクションの複製も、同じカテゴリに入ります。)
- Bulk changes made by the AI are undone in one step. (AI による一括の変更は、1 回で元に戻せます。)

## 0.26.0 — 2026-12-17

A moved or duplicated record goes to the front, the same actions everywhere, and hints that no longer hide under the pointer.
（移動・複製したレコードは先頭に置き、操作はどこでも同じにし、カーソルに隠れない説明を出すようにしました。）

### Added

- **The server checks required fields.** A record made or changed through the HTTP API, the AI tools or find-and-replace can no longer leave a required field empty, as the page already did not allow (GitHub #3). A field that was empty before an edit does not block that edit; an AI-made record leaves a required secret field to the person.
  （**必須の項目を、サーバー側でも確認します。** HTTP API・AI の道具・検索置換で作ったり変えたりするレコードでも、必須の項目を空にできません（ページでは、もともとできませんでした。GitHub #3）。編集の前から空だった項目は、その編集を妨げません。AI が作るレコードでは、必須の秘密の項目は、本人に任せます。）

### Changed

- **A record that is moved or duplicated is put at the front of the list.** In the collection it lands in, it is now the first one the list shows (and a batch keeps the order it had); it used to go with the newest, which was the bottom of a list sorted oldest first and in the middle of one sorted by name. **Settings → Appearance and language → "Moved and duplicated records"** lets you choose the front (the default) or the back of the list instead. A list sorted by name cannot be placed by the saved order, so there the records are held at the front or the back until you leave the collection.
  （**移動・複製したレコードは、一覧の先頭に置きます。** 移動・複製した先のコレクションで、最初に表示される位置に入ります（まとめて移したときは、元の順序のまま）。これまでは「いちばん新しい」扱いで、古い順の一覧では末尾、名前順の一覧では途中に入っていました。**設定 →「見た目と言語」→「移動・複製したレコード」** で、先頭（既定）か後方かを選べます。名前順の一覧は、保存された順序では位置を決められないため、そのコレクションを離れるまで、先頭または後方に留めます。）
- **A record offers the same actions from its right-click menu, from the buttons at the top right of the note view and from the detail window**: edit, duplicate in this collection, copy all, move / copy to another collection, delete. The right-click menu lacked "Copy all" and "Move / Copy", and the note view and the detail window lacked "Duplicate". Someone who may only read is offered "Open" and "Copy all" only.
  （**レコードの右クリックのメニュー、ノート型の右上のボタン、詳細の画面で、同じ操作ができるようにしました**：編集・このコレクション内に複製・全体をコピー・他のコレクションへ移動／コピー・削除。右クリックには「全体をコピー」「移動／コピー」が、ノート型と詳細の画面には「複製」がありませんでした。閲覧だけの人には「開く」と「全体をコピー」だけが出ます。）

### Fixed

- **The hint of a button (what it says in its title), for instance on the four view buttons at the top, was drawn by the browser at the pointer, and the hand pointer lay over its first letters ("Table" could be read as "able").** The app now shows the hints itself, just to the right of the pointer, clear of the hand, after a short wait; they go when the pointer leaves or a button is pressed. This holds for every hint in the app.
  （**ボタンの説明（title）— たとえば画面上の 4 つの表示の切り替え — は、ブラウザーがカーソルの位置に描くため、手の形のカーソルが最初の文字に重なっていました（「テーブル型」が「ーブル型」と読めました）。** アプリ自身が、カーソルのすぐ右隣、手の形から外れた位置に、少し待ってから出すようにしました。カーソルが離れるか、ボタンを押すと消えます。アプリ内のすべての説明が対象です。）
- **The description that shows when the pointer is on a collection in the list at the left lay under the pointer and over the records' text.** It now sits beside the pointer, as a browser's own tip does, follows it, and goes to the other side at the edge of the window.
  （**左の一覧でコレクションにカーソルを合わせたときに出る説明が、カーソルとレコードの文字に重なっていました。** ブラウザー標準の吹き出しと同じように、カーソルの横に出し、カーソルに合わせて動き、画面の端では反対側に出します。）

## 0.25.0 — 2026-11-29

Shared memory for AI: templates, advice and a tool.
（AI のメモリーの共有：テンプレート・助言・道具を追加しました。）

### Added

- **Templates "🧠 AI memory" and "🔑 AI secrets"**: every AI on every machine that can run commands (Claude Code, Codex CLI, Gemini CLI, …) reads and writes the same memory and secrets, kept in one place in your Nextcloud. You can read and correct them in the browser; a correction reaches every AI from then on. The secret values are encrypted with the master key before they are saved.
  （**テンプレート「🧠 AI メモリー」「🔑 AI 秘密情報」**：コマンドを実行できる AI（Claude Code、Codex CLI、Gemini CLI など）が、どのマシンからでも、Nextcloud の 1 か所にある同じメモリーと秘密情報を読み書きします。人もブラウザーで読み、直せます。直した内容は次から全部の AI に伝わります。秘密の値は、マスターキーで暗号化してから保存します。）
- **Advice before a template is used**: choosing an AI template first shows what to know (a Nextcloud user just for the AI, never your own master key, the index and the common rules to add first, an app password per environment) and a link to the guide; "Create collection" then makes it. Templates without advice are created at once, as before.
  （**テンプレートを使う前の助言**：AI 用のテンプレートを選ぶと、まず知っておくべきこと（AI 専用の Nextcloud ユーザーを使う、自分のマスターキーは渡さない、最初に索引と共通のルールを作る、アプリパスワードは環境ごとに作る）と使い方へのリンクを表示し、「コレクションを作成」で作ります。助言の無いテンプレートは、これまでどおりすぐに作ります。）
- **The tool `tools/ai/rb.mjs`** (Node 18 or later) for the AI: read the index, read, write, list and search memories, and read and write secrets, encrypted and decrypted on your side. Overwriting a memory keeps the text before as a version of the record, so a mistake can be put back.
  （**道具 `tools/ai/rb.mjs`**（Node 18 以上）：索引を読む、メモリーの読み書き・一覧・検索、秘密情報の読み書き（暗号化と復号は手元で行います）。メモリーを上書きすると、前の本文がレコードのバージョンに残るので、間違えても戻せます。）
- **Guide "Using RegiBase with AI"** in `docs/ai-guide/` (10 languages): setting up, the instructions to paste into `CLAUDE.md`, `AGENTS.md`, `GEMINI.md` and the like, how to write memories, and what to watch out for.
  （**「AI での使い方」**（`docs/ai-guide/`、10 言語）：準備、`CLAUDE.md`・`AGENTS.md`・`GEMINI.md` などに貼る指示、メモリーの書き方、注意点。）
- The new texts are in all 21 languages.
  （新しい文言は、21 言語すべてに訳しました。）

## 0.24.1 — 2026-11-28

Sync with a KeePass file, both ways.
（KeePass のファイルとの双方向の同期に対応しました。）

### Added

- **Sync with KeePass file** (collection settings → "🔁 Sync with KeePass file"), next to the one-way refresh. It works the way KeePass's own "Synchronize" does: the changes made since the last sync go both ways — a change made in KeePass comes into RegiBase, a change made in RegiBase is written to the .kdbx in your Nextcloud, a record made in RegiBase becomes a new entry (in its group), an entry new in KeePass becomes a record. "Compare" shows each direction and the fields; "Sync now" does it.
  （**KeePass のファイルと同期**（コレクションの設定 →「🔁 KeePass のファイルと同期」）。一方向の「更新」の隣にあります。KeePass 自身の「同期」と同じ考え方で、前回の同期以降の変更を双方向に反映します。KeePass での変更は RegiBase へ、RegiBase での変更は Nextcloud にある .kdbx へ書き込みます。RegiBase で作ったレコードは新しい項目に（そのグループに）、KeePass で増えた項目はレコードになります。「比べる」で向きごとの内容と欄を表示し、「同期する」で反映します。）
- **Changed on both sides**: an entry changed in KeePass and in RegiBase since the last sync is listed with both times; the newer side is chosen, and you can choose the other. A value that only one side has is kept either way.
  （**両方で変更されたもの**：前回の同期以降に KeePass と RegiBase の両方で変更された項目は、両方の日時と一緒に表示します。新しい側が選ばれていて、もう一方に変えられます。片方にしか無い値は、どちらを選んでも残ります。）
- **Deletions only when ticked**: an entry deleted in KeePass (or moved to its recycle bin) and a record deleted in RegiBase are listed; the other side is deleted only if you tick it — a record goes the usual way (Undo works), an entry goes to KeePass's recycle bin.
  （**削除はチェックしたときだけ**：KeePass で削除した（ごみ箱に移した）項目と、RegiBase で削除したレコードを表示し、チェックしたときだけ、もう一方でも削除します。レコードはいつもどおり（元に戻せます）、項目は KeePass のごみ箱に移します。）

### Safety

- The file is written only if it is still the version that was compared (ETag): when KeePass or another device changed it in the meantime, nothing is written and you are asked to compare again. Nextcloud keeps the previous version of the file.
  （ファイルは、比べたときのバージョンのままの場合だけ書き込みます（ETag）。途中で KeePass やほかの端末が変更していたら、何も書き込まず、もう一度比べるよう表示します。ファイルの前のバージョンは Nextcloud に残ります。）
- KeePass keeps the old version of every entry RegiBase changes in the entry's history; RegiBase keeps the old version of the record. What RegiBase does not show — attachments, the history, icons, other fields, the recycle bin — stays in the file as it was.
  （RegiBase が変更した項目の前の内容は KeePass の履歴に、レコードの前の版は RegiBase に残ります。添付ファイル・履歴・アイコン・RegiBase に出ない欄・ごみ箱など、RegiBase が扱わないものは、ファイルにそのまま残ります。）
- Everything happens in your browser, as before: the KeePass password and the passwords are never sent to the server, and RegiBase stores the secret fields encrypted. To tell what changed where, the collection remembers only the IDs and the times of the last sync, no values.
  （これまでどおり、すべてブラウザーの中で行います。KeePass のパスワードも中のパスワードもサーバーには送らず、秘密の欄は暗号化して保存します。どちらで変更したかを見分けるために、コレクションが覚えるのは前回の同期の ID と日時だけで、値は覚えません。）
- An entry imported with more custom field names than the import made fields for (over 40) has the rest in the record's notes as "name: value" lines; the sync gives them fields of their own and does not write those lines into KeePass's notes.
  （追加の欄の種類が多すぎて（40 を超えて）、取り込みのときに「名前: 値」の行としてメモに入れた分は、同期のときに専用の欄に移し、その行を KeePass のメモに書き込むことはしません。）
- One-time passwords are written back the way the entry keeps them (KeePass 2's `TimeOtp-*`, KeePassXC's `otp` or `TOTP Seed`); a new one is written the KeePass 2 way in a KeePass 2 file, as `otp` otherwise.
  （ワンタイムパスワードは、その項目の形（KeePass 2 の `TimeOtp-*`、KeePassXC の `otp` や `TOTP Seed`）のまま書き戻します。新しく設定したものは、KeePass 2 のファイルでは KeePass 2 の形で、それ以外では `otp` で書き込みます。）

### Tested with

- KeePassXC 2.7.12 (KDBX 3.1 and 4) and KeePass 2.57: the synced file opens, shows the changes and computes the same one-time password codes; a change made there is seen as a change in KeePass only.
  （KeePassXC 2.7.12（KDBX 3.1・4）と KeePass 2.57 で確認しました。同期したファイルが開け、変更が反映され、ワンタイムパスワードのコードも同じでした。向こうで変更すると「KeePass での変更」として扱われます。）
- The new texts are in all 21 languages.
  （新しい文言は、21 言語すべてに訳しました。）

## 0.24.0 — 2026-11-27

A KeePass file kept in Nextcloud, and refreshing a collection from it.
（Nextcloud に置いた KeePass のファイルと、そのファイルからのコレクションの更新に対応しました。）

### Added

- **Choose the file from Nextcloud** (Import passwords → "📂 Choose from Nextcloud"): a .kdbx, CSV or JSON in your Files can be picked in the app's own file browser. It is read by your browser straight from your Files, so the KeePass password is still never sent anywhere; the collection remembers where the file is.
  （**Nextcloud からファイルを選ぶ**（パスワードの取り込み →「📂 Nextcloud から選ぶ」）：Files にある .kdbx・CSV・JSON を、アプリのファイル選択画面で選べます。ブラウザーが Files から直接読むので、KeePass のパスワードは、これまでどおり、どこにも送りません。コレクションは、ファイルの場所を覚えます。）
- **Each entry keeps its KeePass ID** (a "KeePass ID" field, not shown in the list, the table or the cards; read-only in the editor). Exporting the collection as .kdbx writes the same IDs back.
  （**各項目が KeePass の ID を持つ**ようにしました（「KeePass の ID」の欄。一覧・表・カードには出さず、編集画面では変更できません）。.kdbx に書き出すときも、同じ ID で書き戻します。）
- **Refresh from KeePass file** (collection settings → "🔄 Refresh from KeePass file"): one way, KeePass is the master and the file is never written to. "Compare" shows what is new, what changed (and in which fields) and what is no longer in KeePass; "Apply the changes" brings it in. Entries are matched by their KeePass ID, so a renamed or moved entry updates the same record. A collection imported with 0.23.0 is matched once by group + title + user name, and gets the IDs from then on. Records made in RegiBase, and fields added in RegiBase, are left alone. Records whose entry is gone from KeePass are deleted only when you tick it. The changed records keep their previous version, and the change can be undone.
  （**KeePass のファイルから更新**（コレクションの設定 →「🔄 KeePass のファイルから更新」）：一方向で、KeePass が「正」です。ファイルには書き込みません。「比べる」で、新しいもの・変わったもの（どの欄か）・KeePass にもう無いものを見せ、「変更を反映する」で取り込みます。項目は KeePass の ID で対応づけるので、名前を変えたり移したりした項目も、同じ記録が更新されます。0.23.0 で取り込んだコレクションは、最初の一回だけグループ・タイトル・ユーザー名で対応づけ、それ以降は ID を使います。RegiBase で作った記録と、RegiBase で足した欄には、手を付けません。KeePass から消えた項目の記録は、チェックしたときだけ削除します。変わった記録は前の版を残し、変更は元に戻せます。）
- **One-time password codes**: a one-time password field (TOTP) of the open record shows the code for now, the seconds it has left, and a copy button. The secrets of KeePass 2 (`TimeOtp-*`, with its length, period and algorithm), KeePassXC (`otp`, and the older `TOTP Seed` / `TOTP Settings`, Steam included) and `otpauth://` URIs are understood; SHA-1, SHA-256 and SHA-512. The code is made in your browser.
  （**ワンタイムパスワードのコード**：開いた記録のワンタイムパスワード（TOTP）の欄に、今のコード・残りの秒数・コピーのボタンを出します。KeePass 2 の `TimeOtp-*`（桁数・周期・方式も）、KeePassXC の `otp` と古い `TOTP Seed`／`TOTP Settings`（Steam も）、`otpauth://` の形に対応します。SHA-1・SHA-256・SHA-512。コードはブラウザーの中で作ります。）

### Notes

- Writing back to the .kdbx (two-way sync) is not in this version.
  （.kdbx への書き戻し（双方向の同期）は、この版には入っていません。）
- The new texts are in all 21 languages.
  （新しい文言は、21 言語すべてに訳しました。）

## 0.23.0 — 2026-11-26

Passwords in and out: KeePass (.kdbx), and the exports of other password managers.
（パスワードの出入り：KeePass（.kdbx）と、ほかのパスワード管理ソフトの書き出しに対応しました。）

### Added

- **Import passwords** (New collection → "🔑 Import passwords"): a KeePass database (.kdbx, KDBX 3 and 4, with a master password and/or a key file), or the export of KeePassXC, Bitwarden (CSV and JSON), LastPass, 1Password, Dashlane, Proton Pass, Chrome / Edge, Firefox, or Passwords (Nextcloud). The format is recognised from the file. Groups, user names, URLs, notes, tags, one-time-password seeds and extra fields come along; the protected fields of KeePass stay secret fields. Attachments, the history and the recycle bin of KeePass are not imported (the dialog says how many).
  （**パスワードの取り込み**（新規コレクション →「🔑 パスワードを取り込む」）：KeePass のデータベース（.kdbx、KDBX 3・4、マスターパスワードとキーファイルに対応）や、KeePassXC、Bitwarden（CSV・JSON）、LastPass、1Password、Dashlane、Proton Pass、Chrome／Edge、Firefox、Passwords（Nextcloud）の書き出しを取り込めます。形式はファイルの中身から判定します。グループ、ユーザー名、URL、メモ、タグ、ワンタイムパスワードの種、追加の項目も取り込みます。KeePass の「保護された欄」は、秘密の欄になります。添付ファイル、履歴、ごみ箱は取り込みません（件数は画面に出ます）。）
- **Export as KeePass** (collection settings → Export → "🔑 Export as KeePass (.kdbx)"): the collection becomes a KDBX 4 file (AES-256, Argon2d) locked with a master password you choose, for KeePass 2 and KeePassXC. The secret fields are decrypted into it, so the file is as sensitive as the passwords it holds; the dialog says so and warns about a short password.
  （**KeePass として書き出す**（コレクションの設定 → 書き出し →「🔑 KeePass（.kdbx）として書き出す」）：コレクションを、決めたマスターパスワードで鍵をかけた KDBX 4 のファイル（AES-256・Argon2d）にします。KeePass 2 と KeePassXC で開けます。秘密の欄は復号して入れるので、ファイルはパスワードと同じだけ大切に扱う必要があります。画面にも、そのことと、短いパスワードへの注意を書いてあります。）

### Security

- **All of it happens in your browser.** The KeePass master password, the key file and what is in the file are never sent to the server. Secret fields are encrypted with your RegiBase key before they are saved (the CSV / JSON import still writes them as they come and encrypts them later). The parts that read and write KeePass files are shipped with the app, not loaded from elsewhere: kdbxweb and the Argon2 of hash-wasm, both MIT (js/vendor/LICENSES.txt).
  （**すべてブラウザーの中で行います。** KeePass のマスターパスワード、キーファイル、ファイルの中身は、サーバーに送りません。秘密の欄は、保存する前に、RegiBase の鍵で暗号化します（CSV／JSON の取り込みは、これまでどおり、そのまま保存して、あとで暗号化します）。KeePass のファイルを読み書きする部品は、アプリに同梱していて、外から読み込みません（kdbxweb と、hash-wasm の Argon2。どちらも MIT）。）
- The RegiBase page now allows WebAssembly (Content-Security-Policy `'wasm-unsafe-eval'`), which Argon2 needs. It does not allow `eval()` of text, and no other page of Nextcloud is changed.
  （RegiBase のページで、WebAssembly を許可するようにしました（Argon2 に必要なため。CSP の `'wasm-unsafe-eval'`）。文章を実行する許可（`eval()`）は、足していません。ほかのページには、影響しません。）

### Notes

- A KeePass file needs the browser's own cryptography, which a page has only over https (or on localhost); on plain http the dialog says so.
  （KeePass のファイルには、ブラウザーの暗号機能が必要です。https（または localhost）のページでだけ使えます。http のときは、画面にそう出ます。）
- The new texts are in all 21 languages.
  （新しい文言は、21 言語すべてに訳しました。）

## 0.22.4 — 2026-11-08

### Fixed

- **Sharing tab ([#1](https://github.com/ktec-nc-apps/RegiBase/issues/1))**: when the existing shares could not be loaded, or the search for people failed, the tab showed an empty list and said nothing. It now says so, with the reason. When the search finds no one, it says that the administrator may let people be found only by their full user name ("Allow username autocompletion" off), as in the Files share dialog.
  （**共有のタブ**：既存の共有を読み込めなかったときや、相手の検索に失敗したとき、タブは何も言わずに空の一覧を出していました。理由とあわせて表示するようにしました。検索で誰も見つからないときは、管理者が「ユーザー名の全体を入力したときだけ見つかる」設定（「ユーザー名の自動補完」がオフ）にしている可能性を、Files の共有画面と同じように案内します。）

## 0.22.3 — 2026-11-08

### Fixed

- Polish: messages with a number now use the right word form for 1 and for 2–4 ("1 element", "2 elementy", "5 elementów"), where they used the form for 5 and more in every case.
  （ポーランド語：数を含む表示で、1 のときと 2〜4 のときの語の形を正しく使うようにしました。これまでは、どの数でも 5 以上の形になっていました。）

## 0.22.2 — 2026-11-07

What the AI assistant actually did is now shown under its answer, the assistant follows the administrator's permissions in AI-Hub, and every translation was reviewed.
（AI アシスタントが実際に行った操作を、答えの下に表示するようにしました。AI-Hub で管理者が決めた許可に従うようにしました。すべての言語の訳を見直しました。）

### Added

- **"What was actually done" under each answer** (with AI-Hub 0.1.7 or later). When the assistant adds, changes or deletes something, the list under its answer shows what really happened — for example "Add records — 1: Yamamoto" — made from the records themselves, not from the assistant's words, with a failure shown as one. If the answer and the list ever disagree, the list is right.
  （**答えの下に「実際に行った操作」を表示します**（AI-Hub 0.1.7 以降）。アシスタントが追加・変更・削除をしたとき、実際に起きたことを、アシスタントの言葉とは別に、レコードそのものから作って一覧にします。失敗した操作は失敗として表示します。答えと一覧が食い違うときは、一覧が正しい内容です。）

### Changed

- **The assistant follows the permissions set in AI-Hub** (AI-Hub 0.1.7 or later): each of its tools says whether it reads, adds, changes or deletes, and what the administrator has not allowed there is not offered to it at all; it then tells you how to do it yourself.
  （**AI-Hub で設定した許可に従います**（AI-Hub 0.1.7 以降）。ツールごとに、読む・追加・変更・削除のどれかを申告し、管理者が許可していない操作はアシスタントに渡しません。そのときは、自分で行う手順を案内します。）
- **The assistant answers in the language you write in**, even when the screen and the data are in another language.
  （**質問した言語で答えます。** 画面やデータが別の言語でも同じです。）
- The README now describes what the assistant can do today.
  （README の AI アシスタントの説明を、今の機能に合わせました。）

### Fixed

- **Translations reviewed in every language.** Japanese was gone through in full — wrong meanings, literal phrasing, terms used two ways and the style of the older change notes — and every other language was checked line by line for wrong meanings, literal phrasing and inconsistent terms.
  （**すべての言語の訳を見直しました。** 日本語は、意味の誤り、直訳、用語の揺れ、古い変更履歴の文体を含めて全体を点検しました。ほかの言語も、意味の誤り、直訳、用語の揺れを 1 行ずつ点検して直しました。）
- The check and cross marks in the list of what was done were too faint to read.
  （「実際に行った操作」の ✓ と ✗ が薄くて読みにくかったのを直しました。）

## 0.22.1 — 2026-11-07

The AI assistant can now work in RegiBase itself; categories for the collection list; date-and-time fields; collection settings wider and in tabs, with Share settings opening on their own tab; snapshots that show what each change did; undo that brings back a deleted collection, and the fixes from a review of the whole app.
（AI アシスタントが、RegiBase の中を自分で操作できるようになりました。コレクション一覧にカテゴリを追加しました。日時の項目を追加しました。コレクション設定を広くしてタブに分け、「共有設定」から開くと共有のタブが開くようにしました。スナップショットで変更の中身が見えるようにしました。元に戻すときに、削除したコレクションも復活させるようにしました。アプリ全体の見直しで見つかった問題も修正しました。）

### Added

- **The AI assistant can work in RegiBase itself** (with AI-Hub). It looks through every collection the person can see — not only the open one — finds records, finds duplicates within and across collections or in one category, and, when the administrator allows it, adds, changes and deletes records, makes collections, renames them, files them in a category, changes their fields and deletes them. It acts with the rights of the person asking, so a shared collection only at its shared level, and every change can be taken back with "↶ Undo"; the page shows the change as soon as the answer comes. Secret collections and secret categories are open to it only after the person has entered their 6-digit key in this session, and "Hide secret collections" closes them to it again. The value of a secret field is never read or written by it: it knows only whether one is filled in, so when removing duplicates it keeps the record that holds a password. In the administration settings, "What it may do" now has a third choice, "Make, change and delete records, fields and collections"; reading covers every collection the person can see.

- **Categories for the collection list**, for when there are too many collections to find your way. Make one with "＋ New category" under "＋ New collection", then put collections in it: in Collection settings (General tab, just under the name), with right-click → "Category…", or by dragging a collection onto the category's heading. A category made this way stays while it is empty. Collections in no category are under "Uncategorized", which is always at the top; the other categories are put in order by dragging their headings. One category is open at a time: Uncategorized at first, and opening another closes the one that was open. Right-click a heading also to remove the category (its collections go to Uncategorized; the collections themselves are not changed). A heading has a large open/close mark and its collections sit one step in, so it is not taken for a collection; the button at the top of the list now shows how many categories and collections there are instead of "All collections". The home screen shows the collections under the same headings. A category can have an icon and remarks (shown on the home screen and when pointing at its heading), and can be made secret with a 6-digit key: it and its collections stay out of the list until the key is entered with "Secret toggle" — the same key as a secret collection shows both. Right-click a heading → "Edit category…" to change its name, icon, remarks or secrecy. Categories are each person's own, so someone a collection is shared with can file it where they like.
  （**コレクション一覧にカテゴリを追加しました。** コレクションが増えて探しにくいときに使います。「＋ 新規コレクション」の下の「＋ 新しいカテゴリ」でカテゴリを作り、コレクションを入れます。入れ方は3つあります。コレクション設定の「基本」タブ（名前のすぐ下）で選ぶ、コレクションを右クリックして「カテゴリ…」を選ぶ、コレクションをカテゴリの見出しにドラッグする、のどれでもできます。作ったカテゴリは、コレクションが0件でも残ります。どのカテゴリにも入っていないコレクションは「未分類」に入り、「未分類」は常に一番上に表示します。ほかのカテゴリは、見出しをドラッグして並べ替えられます。開くカテゴリは1つだけで、最初は「未分類」が開いており、別のカテゴリを開くと、開いていたカテゴリは閉じます。見出しを右クリックすると、カテゴリの解除もできます。解除すると、そのコレクションは「未分類」に移り、コレクションそのものは変わりません。見出しには大きな開閉のマークを付け、中のコレクションを一段下げて表示するので、コレクションと見分けられます。一覧の一番上のボタンには、「コレクション一覧」の文字の代わりに、カテゴリ数とコレクション数を表示します。ホーム画面でも、同じ見出しでコレクションを分けて表示します。カテゴリにはアイコンと備考を付けられます（備考はホーム画面と、見出しにマウスを置いたときに表示します）。カテゴリは6桁のキーでシークレットにでき、「シークレット切り替え」でキーを入力するまで、カテゴリとその中のコレクションを一覧に表示しません。シークレットのコレクションと同じキーにすると、両方まとめて表示されます。名前・アイコン・備考・シークレットは、見出しを右クリックして「カテゴリを編集…」で変えられます。カテゴリは人ごとの設定なので、共有された人も自分でカテゴリに分けられます。）
- **Two new field types: "Date and time" (year, month, day, hours and minutes) and "Date and time (with seconds)".** A value is kept as `2026-11-07 14:30` (or `14:30:05`), so lists, titles and exports show it as it is, and it sorts in time order. The 📅 button adds it to the Calendar as a one-hour event at that time. Changing a field between Date, Year/Month and the two new types keeps the values that fit: a date becomes 00:00 of that day, a date and time keeps its date. Exporting to Tables makes a date-and-time column, and importing one from Tables gives this type.
  （**項目の種類に「日時」（年月日時分）と「日時（秒まで）」を追加しました。** 値は `2026-11-07 14:30`（秒までなら `14:30:05`）の形で保存するので、一覧・見出し・書き出しにそのまま表示され、時刻の順に並べ替えられます。📅 ボタンで、その時刻から1時間の予定としてカレンダーに追加できます。「日付」「年月」と新しい2つの種類の間で項目の種類を変えたときは、変換できる値を残します。日付はその日の 00:00 に、日時は日付の部分だけにします。Tables への書き出しでは日時の列になり、Tables から取り込むと日時の項目になります。）

### Changed

- **Collection settings are wider and in tabs**: General, Lock and secret, Sharing and Data. "Share settings" in the list's menu opens them on the Sharing tab ([#1](https://github.com/ktec-nc-apps/RegiBase/issues/1)): the shares used to sit at the bottom of one long dialog, where they could not be seen without scrolling down. The switch that had to be turned on before the shares were shown is gone: the shares and the form to add one are there at once. The last day of a share is no longer cut short in the list. Someone a collection is shared with sees only what they may use, without tabs.
  （**コレクション設定を広くし、「基本」「ロックとシークレット」「共有」「データ」のタブに分けました。** 一覧の右クリックで「共有設定」を選ぶと、共有のタブが開きます（[#1](https://github.com/ktec-nc-apps/RegiBase/issues/1)）。これまでは共有設定が長いダイアログの一番下にあり、下までスクロールしないと見えませんでした。共有を表示する前にオンにする必要があったチェックもなくし、共有の一覧と追加の欄を最初から表示します。共有の一覧で、共有の最終日が途中で切れないようにしました。共有された人には、タブを使わず、使える項目だけを表示します。）
- **The collection editor (Edit collection) is wider too**, and its labels stay on one line. Both dialogs fit a 1366 × 768 screen. On a phone, the name box of a field is no longer squeezed to one letter.
  （**コレクション編集も横幅を広げ、見出しが途中で折り返さないようにしました。** どちらのダイアログも 1366 × 768 の画面に収まります。スマホで、項目名の欄が1文字分まで細くなる問題も直しました。）
- **Snapshots show what each change did.** Each line names the kind of change and the record, and below it what changed: "Name: old → new" for an edit, the records added or deleted, the fields added. A secret field is shown only as "secret field changed", never with its value, and someone a collection is shared with is shown only what they may see.
  （**スナップショットで、それぞれの変更の中身が見えるようにしました。** 各行に変更の種類と対象のレコードを表示し、その下に変更の中身を表示します。編集なら「項目名：変更前 → 変更後」、追加・削除したレコード、追加した項目などです。秘匿項目は「秘匿項目を変更」とだけ表示し、値は表示しません。共有された人には、見てよい内容だけを表示します。）
- **Undo brings back a deleted collection when it needs to.** When the records of a change belonged to a collection that has since been deleted, and that deletion can still be undone, the collection comes back first, with its settings, fields and records, and the change is undone into it. When it can no longer be brought back, you are asked whether to make a new collection for the records. Changes made before the deletion can still be undone in the collection brought back.
  （**元に戻すときに、必要なら削除したコレクションも復活させるようにしました。** 変更したレコードのコレクションがその後で削除されていても、その削除が元に戻せるなら、まずコレクションを設定・項目・レコードごと復活させ、そこへ変更を戻します。復活できない場合は、新しいコレクションを作ってレコードを戻すかどうかを確認します。削除より前の変更も、復活したコレクションで元に戻せます。）
- **When an undo cannot be done, the reason is shown**, instead of "Nothing to undo".
  （**元に戻せなかったときは、その理由を表示します。** これまでは理由にかかわらず「元に戻す変更はありません」と表示していました。）

### Fixed

- **A secret collection could be opened without its 6-digit key** when its owner had shared it with a group the owner belongs to.
  （**シークレットコレクションが、6桁のシークレットキーなしで開ける場合がありました。** オーナーが、自分も入っているグループとそのコレクションを共有していた場合です。）
- **Someone could send another user's held attachments to the trash** by clearing the snapshots of a collection that was not theirs. Only the owner can do this now.
  （**ほかの人のコレクションのスナップショットを消去すると、そのオーナーが保管していた添付ファイルがゴミ箱へ移る問題を修正しました。** 消去できるのはオーナーだけです。）
- **A secret value could reach someone it was shared with without the key**, through the text shown for reading a field.
  （**秘匿項目の値が、鍵を渡していない共有相手に届く場合がありました。** 欄の読み仮名の表示を通じてです。）
- **Someone a collection is shared with could put back secret fields they cannot change** by undoing their own change. Undo now writes only what their own save could write.
  （**共有された人が元に戻すと、変更できないはずの秘匿項目まで古い値に戻る問題を修正しました。** 元に戻す操作では、その人が保存で書き換えられる範囲だけを戻します。）
- **Undoing a move could put the records into a deleted collection**, where they could not be seen.
  （**移動を元に戻すと、レコードが削除済みのコレクションに戻され、見えなくなる問題を修正しました。**）
- **The secret fields of a duplicated collection could not be opened.** The copy now takes the collection's own key with it.
  （**複製したコレクションの秘匿項目が開けない問題を修正しました。** 複製先にも、そのコレクションのキーを引き継ぎます。）
- **Restoring a backup over secret collections that are not open** stopped part way with no reason given. It now says so before anything is written: open them with their 6-digit key first.
  （**開いていないシークレットコレクションがあると、バックアップからの復元が理由も出さずに途中で止まる問題を修正しました。** 書き込む前に、先に6桁のシークレットキーで開くよう案内します。）
- The order of the entries in `appinfo/info.xml` now follows the Nextcloud app schema.
  （`appinfo/info.xml` の項目の並び順を、Nextcloud のアプリのスキーマに合わせました。）

## 0.21.2 — 2026-10-19

Translations corrected after a review. In sixteen languages, sentences that used another word than the rest of RegiBase — for a snapshot, the master key, a secret field, a record, or the form of address — now use the same one; in Japanese this includes "Undo / change history" and the wording around secret fields and keys. Two Brazilian Portuguese texts that were written the European way — "Definições" for Settings, and the line under the theme setting — now read as they do in Brazil. No feature was added or changed.
（翻訳の見直しを受けて訳を直しました。16 の言語で、スナップショット、マスターキー、秘匿項目、レコード、呼びかけ方について、RegiBase のほかの画面と違う語を使っていた文を、同じ語にそろえました。日本語では「元に戻す / 変更履歴」や、秘匿項目とキーまわりの言い方も直しました。ブラジル向けポルトガル語で、ポルトガルの言い方になっていた 2 か所（設定を表す「Definições」と、テーマ設定の説明）も、ブラジルの言い方に直しました。機能の追加や変更はありません。）

## 0.21.1 — 2026-10-11

Only the Japanese text was rewritten — the README, the App Store description and the changelog — to read naturally. No feature was added or changed.
（README・App Store の説明・変更履歴の日本語の文章を、自然な日本語に差し替えただけです。機能の追加や変更はありません。）

## 0.21.0 — 2026-10-08

An AI assistant, through the new AI-Hub app, and the fixes from a review of the whole app.
（新しいアプリ AI-Hub を利用した AI アシスタントを追加し、アプリ全体の見直しで見つかった問題を修正しました。）

### Added

- **An AI assistant, through the AI-Hub app.** A chat beside the open collection that knows RegiBase. It answers in words and writes out what to type; it changes nothing. **It never sees the value of a secret field**: the browser strips them before anything is sent, and the server drops them again as a second line of defence. Administration settings → RegiBase → AI assistant: on or off, who may use it, what it may read. Shown only when AI-Hub is installed.
  （**AI-Hub アプリを利用した AI アシスタントを追加しました。** 開いているコレクションの横に、RegiBase の使い方を理解したチャットが表示されます。質問には文章で答え、入力すべき内容を示しますが、データを変更することはありません。**秘匿項目の値を見ることはありません**（ブラウザーが送信前に取り除き、念のためサーバー側でも再度取り除きます）。管理者設定 → RegiBase → AI アシスタントで、有効・無効、利用できるユーザー、読み取れる範囲を設定できます。AI-Hub がインストールされている場合にのみ表示されます。）

### Fixed

- **Someone a collection is shared with, view-only, no longer receives its secret fields** in records, exports or searches. They were returned as they stood, in plain text when the owner had not set a master key.
  （**閲覧のみの権限で共有された相手には、秘匿項目が渡らないようにしました。** これまでは、レコード、エクスポート、検索の結果で秘匿項目がそのまま返され、オーナーがマスターキーを設定していない場合は平文のままでした。）
- **Putting a session version back no longer brings back plain secrets.** Encrypting, or changing the master key, now covers the versions kept by session as well; they were left as they were, and restoring one wrote the old text back.
  （**セッションごとのバージョンを戻したときに、暗号化前の秘匿項目が戻らないようにしました。** 暗号化やマスターキーの変更を、セッションごとに保存されたバージョンにも適用するようにしました。これまではバージョンが元のまま残っていたため、戻すと古い内容が書き戻されていました。）
- **A hidden collection's PIN is asked on every path to it**, including the owner's own: changing, duplicating or sharing it, and listing its secrets. Only some of them asked before.
  （**シークレットコレクションでは、オーナー自身の操作も含め、すべての操作で 6 桁のキーを求めるようにしました。** 変更、複製、共有、秘匿項目の一覧表示などで、これまでは キーを求めない場合がありました。）
- **Deleting an account clears the versions kept for it**; they were left behind.
  （**アカウントを削除すると、そのアカウントのバージョンも削除されるようにしました。** これまでは削除されずに残っていました。）

## 0.20.3 — 2026-09-29

Three layers of protection against losing data. A move made on 2026-09-27 could not be undone:
snapshots were limited to a small number shared by every collection, one saved form rewrote each
of its records as a snapshot of its own and pushed everything older out, and a move was only kept
in the collection the records went to.
（データを失わないための3重の保護を入れました。2026-09-27 に行った移動を元に戻せなかったことがきっかけです。スナップショットの件数が全コレクション共通の少ない上限で、項目を1回保存するだけでレコードの数だけ記録されて古い記録が押し出され、移動は移動先のコレクションにしか記録されていませんでした。）

### Added

- **Versions by session.** A version of a collection begins when a record is first changed or
  deleted, and holds everything done until the browser is closed or the user signs out. Any
  version can be put back: changed records get their contents back, deleted and moved records come
  back (and leave the collection they were moved to), records added in it go, and changed fields
  are put back. Open them from the collection's settings.
  （セッションごとのバージョンを追加しました。コレクションのバージョンは、レコードを最初に変更または削除したときに始まり、ブラウザーを閉じるかサインアウトするまでの作業がすべて入ります。どのバージョンも戻せます。変更したレコードは元の内容に戻り、削除・移動したレコードは戻り（移動先のコレクションからは消えます）、そのバージョンで追加したレコードは削除され、変更した項目も元に戻ります。コレクション設定から開きます。）

### Changed

- **Snapshots keep every change and deletion in a collection, with no limit.** A move is kept in
  both collections — from the one it left, a moved record is a deleted record — and undoing either
  puts the records back.
  （スナップショットに、コレクションの変更と削除を上限なくすべて残すようにしました。移動は移動元と移動先の両方に残ります。移動元から見ると、移動したレコードは削除したレコードと同じだからです。どちらを元に戻しても、レコードが戻ります。）
- **Attachments are kept, not trashed.** The attachment of a deleted record, and one an edit
  replaced, goes to a hidden `.snapshot` folder inside the collection's folder, keeps its file id,
  and comes back with the record. It goes to the trash only when nothing can bring it back any more.
  （削除や編集で外れた添付ファイルを、ゴミ箱に移さずに保管するようにしました。コレクションのフォルダー内の隠しフォルダー `.snapshot` に、ファイル ID もそのままで移し、レコードと一緒に戻ります。ゴミ箱に移すのは、もう戻す手段がなくなったときだけです。）
- **Putting a version back clears the collection's snapshots**, and the other half of any move in
  them, so nothing left can undo a change that is no longer there.
  （バージョンを戻すと、そのコレクションのスナップショットと、そこに含まれる移動の対になる記録も消去するようにしました。もう存在しない変更を、残った記録で元に戻さないためです。）
- **Restoring a backup with "overwrite" returns everything to the backed-up state** and clears the
  snapshots, the versions and the held attachments of what was there before. "Merge" and "add" keep
  what is there.
  （バックアップを「上書き」で復元すると、すべてがバックアップ時点の状態に戻り、それまでのスナップショット・バージョン・保管していた添付ファイルは消去されます。「マージ」と「追加」では、今のデータを残します。）
- The per-record versions and the snapshot limit are no longer shown; the versions by session take
  their place.
  （レコードごとのバージョンとスナップショットの件数の設定は、表示しないようにしました。代わりにセッションごとのバージョンを使います。）

## 0.20.0 — 2026-09-25

A release of fixes. Every part of RegiBase was reviewed line by line — the page, the server,
encryption, sharing, backup and restore — and everything the review found is fixed here. Several
of the fixes close security gaps, so **updating is recommended for every installation**.
（不具合を修正したリリースです。画面・サーバー・暗号化・共有・バックアップと復元のすべてを1行ずつ点検し、見つかった問題をすべて修正しました。セキュリティに関わる修正を含むため、**すべての環境で更新をおすすめします**。）

### Security

- **Shared collections are more tightly confined.** Undo, version history, attachments and bulk
  edits now respect the share's permission level, its edit lock and its removal; an editor can
  only write the collection's own fields, and can attach only files they own or may reshare.
  A hidden (secret) collection can no longer be opened by its id without the 6-digit key.
  （共有されたコレクションでできることを、厳しく制限しました。元に戻す操作・バージョン履歴・添付ファイル・一括編集は、共有の権限・編集ロック・共有の解除に従います。編集者が書き込めるのはそのコレクションの項目だけで、添付できるのは自分のファイルか、再共有できるファイルだけです。シークレットコレクションは、6 桁のキーがなければ ID を指定しても開けません。）
- **Sharing follows your Nextcloud sharing settings** — sharing off, group sharing off, "only
  with members of your own groups" and excluded groups — when searching for people, when
  sharing, and when restoring a backup. If the administrator tightens those settings later, a
  share they no longer allow is paused (it cannot be listed or opened) until they allow it
  again; the owner sees it marked **⏸ Paused**.
  （共有は、Nextcloud の共有設定（共有の無効化、グループ共有の無効化、「自分のグループのメンバーとだけ共有」、除外するグループ）に従うようにしました。相手の検索、共有、バックアップの復元のいずれでも同じです。管理者が後から設定を厳しくすると、許可されなくなった共有は、再び許可されるまで停止します（一覧に出ず、開けません）。オーナーの画面には **⏸ 停止中** と表示されます。）
- **Repeated wrong passwords are slowed down** — for the backup password, share passwords and
  the secret-collection key.
  （バックアップのパスワード・共有パスワード・シークレットコレクションのキーを何度も間違えると、しばらく待たないと次を試せないようにしました。）
- **An unlocked share is tied to that share and its password**: changing the share password
  or sharing again locks it.
  （共有のロック解除を、その共有とパスワードに結び付けるようにしました。共有パスワードを変更したり、共有し直したりすると、再びロックされます。）
- Deleting a user or group now removes their shares, so a new account with the same name
  does not inherit them. Images are served only in image formats (no SVG). Reading a
  collection no longer creates folders, and "delete the folder too" only ever removes folders
  under RegiBase's own save folder.
  （ユーザーやグループを削除すると、その共有も削除するようにしました。同じ名前で作り直したアカウントが、共有を引き継ぐことはありません。画像は画像形式でだけ返します（SVG は返しません）。コレクションを読み込むだけではフォルダーを作らず、「フォルダーも削除」で消すのは RegiBase の保存先の中のフォルダーだけにしました。）

### Encryption

- **Secret fields shared with others no longer use your own key.** A share carries the
  collection's own key, wrapped with the share password, and the share password itself never
  reaches the server.
  （秘匿項目を共有するときに、自分のキーを使わないようにしました。コレクション専用のキーを共有パスワードで暗号化して渡します。共有パスワードそのものがサーバーに届くことはありません。）
- **Changing or removing the master key now covers everything** — hidden collections, record
  versions and the undo history included — and is all-or-nothing: if anything cannot be
  converted, nothing is changed.
  （マスターキーの変更・削除を、シークレットコレクション・レコードのバージョン・元に戻す履歴まで含めて、すべてに適用するようにしました。1 つでも変換できないものがあれば、何も変更しません。）
- **New or changed master keys must be at least 8 characters** and are strengthened with
  600,000 PBKDF2 rounds (was 250,000). **Your current master key keeps working unchanged.**
  （新しく設定・変更するマスターキーは 8 文字以上とし、PBKDF2 による 60 万回（これまでは 25 万回）の反復処理で強化するようにしました。**今のマスターキーは、そのまま使えます。**）
- The remembered key is kept in the browser in a form that cannot be read out, per device and
  per login; a device where encryption is off no longer keeps an old key.
  （記憶したキーは、取り出せない形でブラウザーの中に、端末ごと・ログインごとに保存するようにしました。暗号化をオフにした端末には、古いキーを残しません。）
- A failed decryption no longer overwrites the secret value when the record is saved.
  （復号に失敗したレコードを保存しても、秘匿項目の値が上書きされないようにしました。）

### Backup and restore

- **A backup can have a password of its own**, instead of your login password. Restoring
  always asks for your login password first (and the archive's own password, if it has one).
  （**バックアップに、専用のパスワードを付けられるようにしました。** 付けない場合は、これまでどおりログインパスワードを使います。復元するときは、必ず先にログインパスワードを確認します（専用のパスワードを付けたアーカイブでは、そのパスワードも入力します）。）
- Backup and restore stream the data instead of loading it all into memory, so large
  attachments no longer fail.
  （バックアップと復元で、データ全体をメモリに読み込まず、ストリーミングで処理するようにしました。大きな添付ファイルでも失敗しなくなりました。）
- A backup now also brings back settings, shares, templates, hidden collections and the date
  each record was created. An overwrite restore checks the archive first and changes nothing
  if it is not whole; if saving an attachment fails, the files already saved are cleaned up.
  （バックアップから、設定・共有・テンプレート・シークレットコレクション・レコードの登録日も復元するようにしました。上書きで復元するときは、先にアーカイブの中身を確かめ、欠けていれば何も変更しません。添付ファイルの保存に失敗したときは、保存済みのファイルを片付けます。）
- Merge and add match fields by name and type (secret fields only with secret fields), refuse
  a backup made with a different master key, and never merge into a locked collection.
  （「マージ」と「追加」では、項目を名前と種類で照合するようにしました（秘匿項目は秘匿項目とだけ照合します）。別のマスターキーで作ったバックアップは受け付けず、ロック中のコレクションにはマージしません。）

### Editing records

- **Two people editing the same record no longer overwrite each other silently**: the later
  save is stopped and you are asked what to do. Replace-all skips records someone else has
  saved since you loaded them, and tells you how many.
  （同じレコードを 2 人が編集したときに、知らないうちに上書きされないようにしました。後から保存した人には、どうするかを確認します。「すべて置換」は、読み込んだ後にほかの人が保存したレコードを飛ばし、その件数を知らせます。）
- Decimal numbers, URLs without `https://` and e-mail addresses with international domains
  can be saved. Phone fields accept `#`, `*` and full-width hyphens. Only the fields you changed
  are checked against the input rules, and the server now checks them too.
  （数値の項目の小数、`https://` のない URL、国際化ドメイン名（日本語ドメインなど）のメールアドレスを保存できるようにしました。電話番号の項目では `#`・`*`・全角のハイフンを使えます。入力規則で確認するのは変更した項目だけで、サーバー側でも確認します。）
- Saving twice quickly no longer creates two records; switching collections quickly no longer
  shows or edits the wrong records; checkbox values are kept; closing an editor with unsaved
  changes asks first; failed saves are reported.
  （保存ボタンを続けて押しても、レコードが 2 件できないようにしました。コレクションをすばやく切り替えても、別のレコードを表示・編集しないようにしました。チェックボックスの値が消えないようにしました。保存していない変更があるまま閉じようとすると確認します。保存に失敗したときは、その旨を表示します。）
- Saving a template, or editing one, keeps its view and join settings. Bulk edits keep record
  versions.
  （テンプレートを保存・編集しても、表示設定と連結設定が消えないようにしました。一括編集でもレコードのバージョンを残します。）

### Search and import

- Normal search looks only in the values; regular-expression search has help that matches what
  it does, and an invalid or too-heavy pattern is reported instead of matching everything.
  （通常の検索では、値だけを探すようにしました。正規表現の検索は、ヘルプを実際の動作に合わせ、正しくないパターンや重すぎるパターンは、全件を一致とせずにその旨を知らせます。）
- CSV import reads Shift_JIS files (Excel's Japanese CSV) and detects `,` `;` or tab
  separators. Columns whose headings would give the same key are no longer overwritten.
  Contacts import keeps second and later phone numbers, e-mails and birthdays without a year
  (in the notes); JSON import keeps large whole numbers exactly.
  （CSV のインポートで、Shift_JIS（Excel の日本語 CSV）のファイルを読み込み、区切り文字（`,`・`;`・タブ）を自動で判別するようにしました。見出しが同じキーになる列も、上書きせずに取り込みます。連絡先からのインポートでは、2 件目以降の電話番号・メールアドレスと、年のない誕生日をメモに残します。JSON のインポートでは、大きな整数を丸めずにそのまま取り込みます。）

### Other

- `occ` commands mask secret fields unless `--reveal` is given (also for accounts without
  encryption), and `regibase:master` no longer leaves data half-converted.
  （`occ` のコマンドは、`--reveal` を付けない限り秘匿項目をマスクするようにしました（暗号化していないアカウントでも同じです）。`regibase:master` が、データを変換の途中のまま残すことはなくなりました。）
- Error responses no longer show internal messages; names, icons and colours are checked
  against what the database and the page can hold.
  （エラーの応答に、内部のメッセージを表示しないようにしました。名前・アイコン・色は、データベースと画面で扱える長さと形式のものだけを受け付けます。）
- **21 languages**: Portuguese now comes as **Brazilian Portuguese** and **European
  Portuguese** (the previous "Português" was Brazilian and stays selected). All languages were
  reviewed by a second translator, and counts use the right singular or plural form in every
  language (for example "1 Eintrag" / "2 Einträge", or the one / few / many forms of Russian, Polish
  and Czech).
  （**21 言語**に対応しました。ポルトガル語は **ブラジル** と **ポルトガル** の 2 つに分けました（これまでの「Português」はブラジル版で、選んでいた場合は、そのまま選ばれています）。すべての言語の訳を別の翻訳者が見直し、件数の単数形・複数形を全言語で正しくしました（ドイツ語の「1 Eintrag／2 Einträge」、ロシア語・ポーランド語・チェコ語の数による形の違いなど）。）
- The unused full build of Vue is no longer shipped.
  （使っていない Vue のフルビルドを同梱しないようにしました。）

## 0.19.2 — 2026-09-17

### Changed

- **Nextcloud 35 is now supported. There are no other changes.** The supported range
  is widened from 30–34 to 30–35. The app itself is unchanged from 0.19.1: it was tested
  on Nextcloud 35 against the changes that release makes for apps, and ran without
  modification.
  （**Nextcloud 35 に対応しました。それ以外の変更はありません。** 対応範囲を 30〜34 から 30〜35 に広げました。アプリ本体は 0.19.1 から変わっていません。Nextcloud 35 でアプリ向けに変わった点に照らして試験し、修正なしで動くことを確認しました。）

## 0.19.1 — 2026-09-08

### Fixed

- **Fixed a bug where clicking outside a dialog while editing made the edit screen
  disappear.** In every editing dialog — the record editor, collection edit, collection
  settings, Settings and the rest — clicking outside no longer closes it and discards what you
  were entering; close it with ✕, Cancel or Save.
  （**編集中にダイアログの外をクリックすると、編集画面が消えてしまう不具合を修正しました。** レコードの編集、コレクション編集、コレクション設定、設定などのすべての編集ダイアログで、外側をクリックしても閉じず、入力中の内容も消えなくなりました。閉じるときは ✕、「キャンセル」、「保存」を使います。）
- **The package now passes Nextcloud's integrity check.** The signature shipped with 0.19.0
  listed two files the package does not contain (`appinfo/CHANGELOG.md` and
  `appinfo/README.md` — duplicates of the ones at the root), so every server running
  RegiBase reported "Some files have not passed the integrity check" in its admin
  overview. The signature is now generated from the packaged files alone. No app code
  has changed.
  （**Nextcloud の整合性チェックを通るようにしました。** 0.19.0 の署名には、パッケージに含まれていない 2 つのファイル（`appinfo/CHANGELOG.md` と `appinfo/README.md`。ルートにあるファイルの複製）が載っていたため、RegiBase を入れたすべてのサーバーで、管理画面の概要に「Some files have not passed the integrity check」と表示されていました。署名は、パッケージに入れたファイルだけから作るようにしました。アプリのコードは変わっていません。）

## 0.19.0 — 2026-09-01

### New — record version history

- **Each record can keep its last few versions**, the way EditBase keeps numbered versions
  beside a document. Before an edit overwrites a record, its previous state is saved as a
  numbered version (**#01** is the newest; older ones shift down and the oldest falls off once
  past the limit). Open them from a record's **🕐 Versions** button and **put any one back** —
  restoring is itself reversible, because the current state is kept as a version first.
- In **Settings**, set **how many versions to keep** per record (0–99; nought turns it off) and
  **when one is taken** — only when you ask, or every time a record is edited.
- This is **separate from the snapshot / undo history**: a version stays even after its undo
  entry has aged out of the account-wide log, so it is a longer-lived safety net for one
  record's contents.
- Added translations for the new text in all 20 languages.

### Fix

- **Fixed the ☰ button appearing on the desktop layout next to the collection title, where
  pressing it did nothing.** It is a small-screen control that opens the collections sidebar
  (already always visible on wider screens); a style rule was letting it show on the desktop
  layout too.

## 0.18.35 — 2026-08-27

### Fix — the attachment save folder is now created

- **Fixed a bug where the data save folder was not being created.** Added a **Base folder**
  setting in **Settings**, and fixed collection creation so that it now creates — under the base
  folder, named after the collection — the folder that should have been created all along.
- The **Base folder** (default `RegiBase`) can now be set in **Settings**. It is the parent
  folder, under Files, where each new collection stores its images and files
  (as *base folder / collection name*).
- Existing collections that never got a folder are repaired automatically: opening RegiBase now
  creates the save folder for every one of your collections that is still missing it.
- **Folder-name clashes are handled on creation.** If a new collection would reuse another
  collection's save folder, RegiBase asks whether to share that folder or to create a new one
  with a number added (e.g. *Credit card (2)*).
- **Deleting a collection never removes a shared folder.** If the save folder is also used by
  another collection, the delete dialog says so and keeps the folder (delete it manually if you
  really mean to) — so one collection's deletion can no longer take another's attachments.
- When you **delete a collection** you can now also **move its save folder to the trash**
  (off by default). If the folder still holds files, RegiBase tells you that the saved data
  will be moved to the trash (from where it can still be restored).
- **Fixed a bug where editing a collection's save-folder path directly had no visible effect.**
  Saving a hand-edited folder path now also **moves (renames) the folder in Files**, carrying
  any files inside it along — previously only the database pointer changed, so the folder in
  Files was left untouched and the change did not appear to take effect.
- Added translations for the new text in all 20 languages.

## 0.18.13 — 2026-08-21

### Rename the save folder together with the collection

- When you **rename a collection's title**, RegiBase now asks — in a dedicated dialog — whether to
  **rename that collection's save folder to match**. Your images and files stay exactly where they
  are; only the folder name changes. Pick **“Rename the folder”** or **“Keep the folder name”**.
- The prompt only appears while the save folder is still the auto-derived one (named after the
  collection). If you have pointed the collection at a **custom folder**, it is left untouched.

## 0.18.12 — 2026-08-17

### New logo

- RegiBase has a **new logo**. The refreshed two-color mark now appears throughout the app — the
  sidebar header, the loading screen and the sign-in card — and the app icon in the Nextcloud
  navigation bar has been updated to match.

## 0.18.11 — 2026-08-12

### Fixes

- **Secret toggle window**: titled **“Secret toggle”** to match the button it opens, and the
  small stray horizontal scrollbar in that window is gone.
- **Note view**: the title list no longer shows a spurious horizontal scrollbar.
- **Session handling**: reloading the page keeps you on the collection you had open, but when the
  login session has ended — the browser was reopened, or the session was lost — RegiBase now
  returns to the **collection list (home)** instead of reopening the last collection. A hidden
  (secret) collection is never reopened automatically.

## 0.18.10 — 2026-08-11

### Note view — a 3-pane, notes-app style layout

- A new **Note view** joins the existing List / Table / Cards views. The view switcher now reads
  **List · Table · Note · Cards**.
- It turns the main area into a **title list** and a read-only **content** pane. Together with the
  collection list in the left sidebar — which acts as the “group” column — it reads like a
  three-pane notes app: pick a collection on the left, scan its records in the middle, click one
  to read it on the right.
- The content pane is laid out like a notes app: **each field is shown as a heading with its value
  in a soft, rounded box** and a one-tap copy button. Multi-line values keep their line breaks.
- Selecting a record shows it read-only; **Edit / Duplicate / Move / Delete** are available inline
  without leaving the view. Long record lists scroll smoothly, and the open record stays selected.

### Reopen where you left off

- When a collection is open, **reloading the page now returns to that collection** instead of the
  home screen. Going back to “All collections” clears it, so a reload then stays on the home screen.
  (Secret collections are excluded — see below — so a reload never re-opens them without the key.)

### Secret collections — hide a collection from the list

- A collection can now be marked **secret** in its settings and protected with a **6-digit numeric
  key**. Secret collections are **hidden from the collection list and the home screen**.
- A permanent **“Secret toggle”** button under “＋ New collection” opens a passcode-style prompt.
  Enter the 6-digit key and the matching collections appear **for the current session only** — a
  reload, or pressing the button again, hides them once more. Nothing is unlocked on the server.
- **This is a visibility lock, not encryption — and it is completely separate from the encryption
  master key.** The 6-digit secret key only decides whether a collection is *shown in the list*.
  It does **not** encrypt any records, and it is **not** the master key used by encrypted “secret
  fields”. Making a collection secret does not encrypt its data; for confidentiality, use secret
  fields together with the master key, which are unchanged by this release. The 6-digit key itself
  is stored only as a bcrypt hash and is never sent to the browser.

## 0.17.6 — 2026-08-06

### Compatibility

- Declared support for **Nextcloud 34** (verified on Nextcloud 34.0.2 with PHP 8.5 — install,
  migrations, records, sharing, search and the occ commands all pass). No code changes.

## 0.17.5 — 2026-07-30

### Sharing

- Collections can now be shared with **groups**, not only individual users (the picker searches both;
  users and groups are shown with distinct icons).
- Share recipients can no longer edit a collection's **fields or settings** (owner only). Their
  record-level rights (view / edit / delete) are unchanged.

### Per-collection settings

- **Attachment folder per collection** — choose, by typing a path or browsing Files, where each
  collection's images and files are saved. Default: `RegiBase/<collection name>`. The record editor
  warns you if it is left blank.
- **Map service per collection** — override the default per collection. Added **Yahoo! Maps (Japan)**
  and **Bing Maps**. The old global folder and map settings were removed (now per collection; the map
  default is Google Maps).

### Views & fields

- Per-field **Show in: List / Table / Cards** toggles — pick which fields appear in each view. For a
  concatenated group, its leading field governs the whole group.
- Removed the "detailed list" and "thumbnail cards" views; the list and card summaries now follow the
  per-field toggles and show a concatenation/parentheses-aware one-line summary.

### Password generator

- New defaults: 12 characters, no symbols, at least 2 of each selected character type, maximum length 30.
- New option "start the first character with a letter" (on by default); the approximate number of
  possible passwords is shown after the entropy.
- The generator defaults can be set from Collection settings.

### Performance

- **Find & replace** now applies every change in a single request instead of one request per record —
  dramatically faster on large collections.
- The bundled emoji font is no longer downloaded on devices that already have a colour-emoji font,
  for a faster first load.

## 0.17.0 — 2026-07-30

### Encryption (master key)

- Reworked master-key management: set/change, remove (back to plain text), and sign-out are now
  clearly separated; terminology unified to "master key".
- Secret fields are now encrypted automatically when a collection's secret flag changes (background
  sweep) — the manual re-encrypt option was removed.
- New occ command `regibase:master` (status | set | change | remove).

### Search & replace

- In-collection search can now use regular expressions (server-side PCRE: case-sensitive, `(?i)`
  supported, Unicode-aware).
- New Replace: bulk-replace text across matched records (`$1` group references, undoable from
  Snapshots).
- Regex help ("?" chip): a two-page reference — token list plus worked examples.
- New occ option `regibase:find --regex`.

### Snapshots (formerly Undo)

- "Undo" renamed to "Snapshots"; scope changed from a single global timeline to per-collection.
  Opened from ⚙️ Collection settings; roll back to any point. Richer summaries with icons and hover
  detail.

### Display & editor

- Columns with no data are shown with a faint header in the list view.
- Each field shows a "filled / total" record count in the collection editor.
- Concatenation can wrap the target in parentheses (half- or full-width); fixed parentheses
  disappearing when a field was empty.

### Layout & fixes

- The sort control ("Sort") moved next to Duplicate; search/replace box relaid out (aligned left
  edges, wraps on narrow widths).
- Fixed dark-mode select text being invisible and an oversized hover box.

## 0.16.0 — 2026-07-30

### Concatenation (display combining) — reworked

- In the collection editor, each field can pick a **Concatenate with** target — the next field to
  show it combined with — and its own **separator** (none / half-width space / full-width space /
  custom symbol) placed between them. Chain fields (A→B→C) for a 3-/4-way combine, e.g. last name →
  first name → “Yamada Taro”, or furigana last → first as a second group.
- The field being combined into shows a “Concatenated from …” note; combined columns are marked with
  🔗 and pulled to the front in the table view, and appear as one item in the detailed list.
- This only changes how records are **displayed** — the stored data is never merged. (Field names
  are now required.)

### Fixes

- Deleting a whole collection can now be undone — the ↶ Undo button appears after a collection
  delete.
- Switching the view or sort order no longer fills up the change history.

## 0.15.1 — 2026-07-30

### Undo & change history

- Every change — records, fields, collections, imports and moves — is now recorded and can be
  reverted with **Ctrl+Z** or the **↶ Undo** button in the toolbar. A whole schema save (field
  changes together with any record-data migration) is undone in a single step.
- Settings has a **change-history** view and a configurable retention limit (default 100 changes;
  set 0 to turn history off). Changes beyond the limit are discarded oldest-first.

### New field types

- **Choices (radio)** — pick one option from a set of radio buttons.
- **Choices (checkboxes)** — pick several options; the selected values are stored together.
- The previous **Choices** type is now labelled **Choices (dropdown)**.

### Concatenation groups

- In the collection editor each field can be given a **Concatenate** group number. Fields sharing a
  group are shown combined — joined in field order — as one column (table view) or one line
  (detailed list), e.g. last name + first name, and furigana last + first as a second group.
  This is independent of the Emphasis (title) setting; combined columns are pulled to the front.

### Also included since the last release (0.14.x)

- **Emphasis (record name):** the list-title marker is now **🏷️ Emphasis** (previously “★ Title”),
  and more than one field can be a key — their values combine in field order to form the record's
  name (e.g. first + last name), shown in bold, and optionally as one leading column in the table
  view with a chosen separator.
- New collections open in the **table** view by default.
- The collection editor is titled **Edit collection**; its field list auto-scrolls while you drag
  to reorder.
- Supports **Nextcloud 33**.
- **Fix:** reordering fields right after renaming one could prune that field's record data on save.

## 0.14.13 — 2026-07-29

### Emphasis (record name) fields

- The list-title marker was renamed to **🏷️ Emphasis**, and a field list can now have more
  than one. When several fields are emphasized, their values are combined in field order to form
  the record's name (for example first name + last name), skipping any empty parts. Emphasized
  values are shown in bold. (The marker was previously “★ Title”.)
- Collection settings can combine the emphasized field(s) into a single leading column in the
  table view, with a chosen **separator** — none, a half-width space, a full-width space (offered
  for CJK languages), or a custom symbol.

### Editing

- New collections now open in the **table (spreadsheet)** view by default.
- The collection editor is titled **Edit collection**, with a short note on what it changes.
- While reordering fields by drag in the collection editor, the list now auto-scrolls when the
  pointer nears the top or bottom edge.

### Compatibility

- Supports **Nextcloud 33**.

### Fixes

- Reordering fields by drag in the collection editor right after renaming one could, on save,
  leave a field's data mismatched and prune it. Field keys are now kept pinned to their field
  regardless of order, and the edited field is committed before a drag begins.

## 0.14.1 — 2026-07-28

### Edit lock (view-only collections)

- A collection's settings now include an **Edit lock**. While it is on, the collection is
  view-only: records and fields cannot be added, edited or deleted, and a 🔒 mark is shown next
  to it in the collection list. It is enforced on the server, not only in the interface.

### Field editing

- Changing a field's type or its Secret setting, or removing a field, now migrates the existing
  record data instead of leaving it inconsistent: values are decrypted when Secret is turned off
  and encrypted when it is turned on; values that no longer fit the new type are cleared; a Select
  field keeps existing out-of-range values by adding them to its choices; and data and attachments
  left by removed fields are cleaned up.
- The effects are listed in a single confirmation first. Any change that deletes data now needs a
  checkbox confirmation rather than a single click.

### Encryption

- Settings has a **Re-encrypt secret fields** action for secret values still stored as plain text
  (for example when encryption was enabled later). Turning a field into a secret field also offers
  to encrypt its existing values.
- The encryption section of Settings was rearranged so each action has a short description.

### Fixes

- Sorting a field of dotted values such as IP addresses treated them all as the same number and
  left them unsorted; they now sort in natural order.

## 0.13.1 — 2026-07-25

### Address field type

- The map link is now a dedicated **Address** field type instead of a per-field checkbox.
  Pick the *Address* type and its value gets a 🌐 button that opens it in your chosen map
  service (Google Maps / OpenStreetMap / Apple Maps). The built-in templates and the Contacts
  import now use this type for address fields.
- The map button uses a clearer 🌐 (globe) icon and sits before the copy button.

## 0.13.0 — 2026-07-25

### Reminders in your Calendar, and map links for addresses

- **Add a reminder from a date.** Date and year/month fields now show a 📅 button in the
  record detail. It opens Nextcloud Calendar's own new-event editor (in a popup) prefilled
  with that date as an all-day event, where you set the title, reminders and repeat and save.
  The button is shown but disabled when the Calendar app is not enabled.
- **Map links for addresses.** A new per-field option, **🗺 Map link**, can be turned on for
  text fields (for example an address). Such fields show a 🗺 button in the record detail that
  opens the value in a map. Choose the map service — **Google Maps, OpenStreetMap or Apple
  Maps** — in Settings.

## 0.12.15 — 2026-07-25

### Fix: fields could share one value

Adding several fields at once — most often when their labels were non-Latin (Japanese,
Chinese, and so on) — could give them the same internal key. Fields that share a key also
share a single value, so editing one (for example a date) filled the others with the same
entry. Field keys are now guaranteed unique at three levels: the client's key generator no
longer collides within a single pass, the schema editor de-duplicates keys on save, and — the
decisive guard — the server enforces uniqueness at the one place every field is written, so no
import, restore, or future client regression can reintroduce a collision. Existing collections
already affected are repaired by giving their duplicated fields distinct keys.

## 0.12.14 — 2026-07-24

### Password generator: choose the symbols and set per-class min/max

The generator now gives the same fine control KeePass does, with the constraints kept
mutually consistent so you can never configure a request it cannot fulfil.

- **Choose which symbols are allowed.** The full symbol palette is shown as a grid; tap to
  include or exclude each one, with All / None shortcuts. Only the symbols you keep can appear.
  (A symbol that is also a look-alike, such as `|`, is struck through while "exclude look-alike
  characters" is on.)
- **Minimum and maximum occurrences per character type.** Each of uppercase, lowercase, digits
  and symbols has its own min and max. "min 2 / max 4 digits", "at least one symbol", "no more
  than one uppercase" — all expressible. A blank max means no limit.
- **Exclusive (mutually-consistent) handling.** Every change is reconciled so the request stays
  generatable: a max is never below its own min, the total of the minimums never exceeds the
  field's ceiling, and the length is clamped into the window the minimums and maximums allow.
  The length slider's own floor and ceiling move with the constraints, so an impossible
  combination simply cannot be entered.
- Guarantees hold exactly: with 5000 sample draws, every minimum is always met, no maximum is
  ever exceeded, and min == max produces exactly that count.
- Your choices (symbol set, per-class min/max, length) are remembered between uses, and a
  field's own input rule still wins — a digits-only or hexadecimal field ignores the controls
  that do not apply to it.

## 0.12.13 — 2026-07-24

### Password generator for secret fields

Every secret field in the record editor now has a 🎲 button next to the reveal eye, and the
share password in the collection settings has one too. The master key deliberately does not —
it is the one password you have to be able to remember and re-type.

- Length 4–128 with a slider, and the four character classes (A–Z, a–z, 0–9, symbols) as
  independent toggles. At least one character from every selected class is guaranteed.
- Characters are drawn from `crypto.getRandomValues` with rejection sampling, so every
  character is uniformly distributed — `% n` on a raw 32-bit draw would quietly favour the
  low end of the alphabet — and the result is shuffled with the same source.
- Optional "exclude look-alike characters" (`0 O 1 l I |`), for passwords that have to be
  read aloud or typed from a printout.
- Strength is shown as real entropy — length × log₂(alphabet) — not as a guess at what a
  password "looks" strong.
- A field's own input rule is respected: a digits-only or hexadecimal field can only produce
  what it accepts, and the length range is clamped to the field's minimum and maximum, so a
  generated value can never be rejected by the rule of the field it was generated for.
- The generated value never leaves the browser. It is encrypted client-side like any other
  secret when the collection has encryption enabled, and it is cleared from memory when the
  dialog closes.
- Symbols exclude space, quote, backtick and backslash — the characters that get mangled in
  shells, CSV round-trips and copy-paste.

## 0.12.12 — 2026-07-23

### Emoji are drawn by the app, not by the viewer's device

0.12.11 bundled the full emoji set but kept it as a *fallback* behind the device's own font.
That does not fix flags, and the reason is worth writing down: **Segoe UI Emoji has glyphs
for the regional indicator letters**. It reports 🇯 and 🇵 as covered and simply draws them as
two boxed letters instead of forming 🇯🇵 — so nothing is "missing", the browser never falls
through, and the bundled font was never even downloaded. Taking only the flag code points
away from the device font does not work either: U+200D has to travel with them or
🏳️‍🌈 🏳️‍⚧️ 🏴‍☠️ split into a bare flag, and once U+200D belongs to a different font than the
base character, **every** ZWJ emoji comes apart — families, couples, professions, hair
colours.

- All 1,849 emoji are now rendered from the bundled Noto Color Emoji subset (SIL OFL 1.1),
  on every platform. A device's own emoji font is kept behind it only as a safety net for a
  failed download.
- Verified on three simulated devices — a complete emoji font, a Windows-like one (has the
  regional indicator glyphs but cannot form flags), and none at all: all 1,849 render
  identically in each, flags and ZWJ sequences included.
- The font applies only to the elements that display an icon, so the app's own UI keeps the
  platform look and body text is untouched — characters such as © ® ™ ↔ stay plain text.
- Cost: one cached 1.7 MB download. Collections are shared, so consistent rendering is the
  point — everyone now sees the icon the person who picked it saw.

## 0.12.11 — 2026-07-22

### Emoji no longer depend on the viewer's device

0.12.10 shipped a flag-only font, which treated the symptom. The cause is that the app was
letting whatever emoji font a device happens to ship decide whether an icon is readable —
and flags are simply where that shows up first, because **Windows has no flag glyphs on any
version** (Segoe UI Emoji draws 🇯🇵 as a boxed "JP" and 🏴󠁧󠁢󠁷󠁬󠁳󠁿 as an empty box, a deliberate
omission that updates will not fix). The same gap hits anything newer than the device's
font: Segoe UI Emoji only gained the Unicode 13/14 additions (🫠 🫰 🫡 …) in Windows 11 22H2.
Collections get shared, so an icon has to survive being viewed on someone else's screen.

- RegiBase now carries **all 1,849 emoji** it offers, as a subset of Noto Color Emoji
  (SIL OFL 1.1) — the vector COLRv1 build, 1.7 MB where the bitmap build of the same
  coverage would be 4.4 MB.
- It is a **fallback, not a replacement**: the first `@font-face` is `local()` only and
  names the platform emoji fonts, so a device with a complete font uses its own and
  downloads nothing. Font fallback reaches the bundled file only for the glyphs the
  platform font turned out to be missing, and the browser caches it from then on.
- Measured on three simulated devices — complete emoji font: **never fetched**; Windows-like
  (emoji font present, no flags): fetched the first time a flag is drawn, **not** on app
  start; no emoji font at all: fetched on load, and every one of the 1,849 renders.
- The font pair applies only to the elements that display an icon, never to body text, so
  characters such as © ® ™ ↔ stay plain text everywhere else.

## 0.12.10 — 2026-07-22

### Flags now render on Windows

- Windows ships no flag glyphs: Segoe UI Emoji draws 🇯🇵 as a boxed "JP" letter pair and
  🏴󠁧󠁢󠁷󠁬󠁳󠁿 as an empty box, so the 269 flags in the icon picker were unusable there. RegiBase
  now carries a **flag-only subset of Noto Color Emoji** (SIL OFL 1.1) and declares it
  with a `unicode-range` limited to the flag code points: the browser fetches the file
  the first time a flag is actually drawn — not on app start — and then caches it. Every
  other emoji still comes from the system font, so nothing else changes.

## 0.12.9 — 2026-07-22

### The icon picker now holds every Unicode emoji

- The collection icon picker used to offer a hand-picked 425 emoji. It now contains the
  **complete Unicode 14.0 set — 1,849 emoji**, in the nine official Unicode groups
  (Smileys & Emotion, People & Body, Animals & Nature, Food & Drink, Travel & Places,
  Activities, Objects, Symbols, Flags), in the official emoji-ordering sequence.
  Flags, arrows, numbers, professions, hair variants, family and couple sequences — all
  of them are now selectable. (Skin-tone variants are not listed separately, matching
  the Unicode emoji-ordering chart itself.) The curated **Recommended** set stays as
  the first tab.
- **Search box**: type to filter across all 1,849 by name or keyword, in your own
  language (CLDR names for all 12 UI languages). Japanese search is kana-insensitive,
  so "ねこ" finds ネコの顔.
- **Group tabs** replace one long scroll, and hovering an emoji shows its name.
- The emoji set is fetched only when the picker is first opened, so the app starts
  just as fast as before.
- The icon input accepts longer sequences (16 units instead of 8, and 16 instead of 4 in
  the CSV/JSON import step), so multi-codepoint emoji such as 🏴󠁧󠁢󠁷󠁬󠁳󠁿 or 👩‍❤️‍💋‍👩 can be typed
  or pasted without being cut off.

### Translations

- The emoji category names and the picker tooltip were only translated into Japanese and
  English; they are now translated into **all 12 languages**.
- Fixed: `Click to choose an icon` was stored outside the `translations` block of
  `l10n/ja.json` and `l10n/en.json`, so it stayed English whenever the in-app language
  selector was used.

### The picker is now available everywhere an icon is set

- The icon picker used to exist only in collection settings. It is now offered in the
  **CSV / JSON import**, the **Contacts import**, the **Tables import** and the
  **template editor** as well — the same picker, shared, so it always shows the same
  1,849 emoji. Contacts and Tables imports previously had no icon field at all and
  always produced 👤 / the table's own emoji; you can now choose one up front.

### Fixed: the Nextcloud user-status menu was broken on RegiBase pages

- RegiBase loads the "global" build of the Vue 3 runtime, which publishes `window.Vue`.
  A third-party library bundled into Nextcloud core (vue-resize) auto-installs into that
  global with the Vue 2 API — `window.Vue.use(...)` — which throws on a Vue 3 namespace
  and aborted the script that renders the user-status menu. RegiBase now keeps its Vue
  copy private and leaves `window.Vue` untouched.

## 0.12.7 — 2026-07-21

- The collection list in the left sidebar can now be **reordered by drag & drop**. Drop
  targets are highlighted while dragging, and the new order is saved immediately (no
  save button). Collections shared with you by other users are not draggable.

## 0.12.6 — 2026-07-21

- Added a Japanese summary/description to the Nextcloud App Store listing, which
  previously had English text only.
- Reorganized the README into a consistent English-then-Japanese layout and added the
  screenshots that were previously missing from it.
- Minor cleanup: unified the author name to “KTEC”.

## 0.12.5 — 2026-07-19

- Collection names in the collection list (sidebar and the home card grid) now wrap to
  **up to three lines** (previously two), with an ellipsis (…) at the end of the last line.
- Hovering a collection in the left sidebar now shows a **popup with its description**.
- In collection settings, the **Delete collection** button is now left-aligned, separated
  from Cancel / Save on the right.

## 0.12.3 — 2026-07-19

- Collection names in the collection list (sidebar and the home card grid) now wrap to
  **up to two lines**, with an ellipsis (…) at the end of the second line when longer —
  instead of being cut off on a single line.

## 0.12.2 — 2026-07-19

### Reorder UX improvements

- **Clearer toolbar**: the view sort is now labelled **👁 View** (display order only),
  visually separated from the outlined **⇅ Edit saved order** button (which rewrites the
  stored registration order). The view options are renamed to “Registration order”.
- **Sort by up to 5 fields**: the reorder dialog now takes multiple sort keys with a
  priority order (add / remove keys), each ascending or descending.
- **Readable preview rows**: each row in the reorder list now shows the record title in
  bold plus the value of every selected sort field, so choosing a field immediately shows
  that field’s content on every row (fixes rows appearing blank).

## 0.12.1 — 2026-07-19

### Reorder records (registration order)

- New **⇅ Reorder** button in the record toolbar (edit permission). It changes the
  **stored registration order** of the records — not just the current view sort.
  - **Drag** rows to arrange records by hand, or
  - **Sort by a field** (ascending / descending) to reorder them by any non-secret,
    non-attachment field's value (numeric-aware).
- Saving writes a per-record `sort` position and switches the view to registration
  order so the result is immediately visible. A new `sort` column is added to the
  records table (existing records keep their current order).

## 0.12.0 — 2026-07-17

### Command-line access (occ)

- New **occ commands** to read RegiBase from the server console / scripts:
  - `occ regibase:collections [--user=UID]` — list collections (with record counts)
  - `occ regibase:records <collection> [--user=UID]` — list a collection's records
  - `occ regibase:get <collection> <record> [--field=KEY] [-o json]` — show one record;
    `--field` prints a single value raw (handy for scripts)
  - `occ regibase:export <collection> [--format=json|csv]` — export a collection
  - `occ regibase:find <collection> <query>` — search records by field value
- All commands are **read-only**. `<collection>` accepts an id or a name.
- **Secret fields** stay encrypted by default (shown masked). Add `--reveal` to
  decrypt them; the master password comes from the `REGIBASE_PASSWORD` environment
  variable or an interactive hidden prompt (or `--password`, discouraged). The
  server-side decrypt mirrors the browser's PBKDF2/AES-GCM exactly and verifies the
  password before revealing anything.

## 0.11.5 — 2026-07-16

- Fix: the collection-settings **icon picker** was clipped by the scrolling modal,
  hiding the lower icons. It now opens as a centered, fully scrollable panel.

## 0.11.4 — 2026-07-16

- App Store **screenshots refreshed** to 0.11.3 — new app icon, colour bands,
  collection sharing, Tables integration, duplication and custom/editable templates.
- Full **Japanese** strings for the icon-picker tooltip and the import example.
- Minor code cleanup (removed an unused import).

## 0.11.3 — 2026-07-16

- Updated the App Store description to cover collection sharing, custom/editable
  templates, collection duplication and Nextcloud Tables integration.

## 0.11.2 — 2026-07-16

- App-menu icon now loads from a versioned filename so icon updates are picked up
  immediately (no browser cache clearing needed).

## 0.11.1 — 2026-07-15

- New **app icon** (database "RB" mark) — monochrome, themable in the app menu and
  as the in-app / sidebar logo (light & dark).
- Packaging: the app-store signature now covers only shipped files.

## 0.11.0 — 2026-07-15

### Duplicate a collection
- **Duplicate** a collection from its settings. A dialog lets you rename the copy
  and, with a checkbox, **also duplicate every record** (data) — attachment files
  are copied too, so the duplicate is fully independent. Left unchecked, you get an
  empty copy with the same fields.

### Custom templates & editable built-in templates
- **Save as template**: turn any collection's field design into a reusable template
  that appears in the New-collection picker.
- **Edit templates**: every template in the picker (built-in or custom) has an edit
  button that opens the field designer plus name / icon / colour / description.
- **Editable built-in templates**: editing a shipped template stores a *personal
  override* — the shipped default is never lost, and **↺ Reset to default** restores it.
- Custom templates can be deleted; each picker card is tagged **Custom** or **Edited**.

## 0.10.13 — 2026-07-15

### Collection sharing (0.10.0)
- Share a collection with other Nextcloud users at three levels: **view / edit / delete**.
  Edit-only cannot rename the collection or delete records; delete adds record deletion;
  field definitions, collection deletion, transfer and re-sharing stay owner-only.
- Optional **access password** for a share (hashed, enforced per session with an unlock prompt).
- Optional **secret-field sharing**: the owner enters their master password once in the share
  panel; the encryption key is wrapped with the share password and stored, so recipients can
  decrypt secret fields — while the server never sees the key or plaintext. Without a master
  password, recipients see secrets masked and cannot reveal or copy them.
- **Share badges** before the title icon on home cards and the sidebar (shared by you /
  shared with you).
- Collection-settings **share panel is collapsible** (▶ / ▼, "click to expand") with a badge
  showing the number of existing shares.

### Nextcloud Tables integration (0.10.3)
- **Import from Tables**: turn a Tables table into a new collection — column types are mapped
  to RegiBase field types (text / number / date / selection …) and rows imported as records.
  Tables is not modified.
- **Export to Tables**: write a collection into a new Tables table. Secret and attachment
  fields are skipped (their stored values are ciphertext / file ids).
- In-process bridge to the Tables app services; the feature is hidden when Tables is absent.

### Imports
- **JSON import** surfaced in the file button ("Import from CSV / JSON file") — already
  supported by the importer, now discoverable.
- **Contacts / Tables** import & export buttons **grey out** when the required app is not installed.

### UI / UX
- Collection **colour band** down the left edge of home cards and before the sidebar icon,
  so the colour is meaningful for identification.
- "Color" renamed to **カラー**; **Color and Icon laid out side by side** (50 / 50).
- **Icon picker is a popup** opened by pressing the icon mark (was an always-open palette).
- **Custom permission dropdown** replacing the native `<select>` for reliable centred rendering
  across browsers.
- **Icons on every section title** in Settings and Collection settings; section bodies
  **indented** so titles stand out.
- **Export section icon**, **Cancel button** on the collection-settings modal, and the New
  collection window title matches the button.
- **Lazy template loading** for a faster home screen.

## 0.9.6

- Internationalization now uses **English as the source language** (the Nextcloud /
  Transifex convention). Japanese and the 10 other languages are translations, so
  community translators can contribute. No user-facing change; all 12 languages work
  as before.

## 0.9.5 — initial public release

Personal database app for Nextcloud with:

- Custom form templates and per-field input rules
- Views: list, detailed list, spreadsheet-style table (frozen first column,
  grab-to-scroll), cards, image gallery
- Optional client-side encryption (AES-GCM) for secret fields
- Password-protected full backup & restore (AES-256 ZIP; overwrite / merge / add)
- Import from CSV / JSON (e.g. Google Password Manager) and from Nextcloud
  Contacts (including photos)
- Attach images and files from Nextcloud Files or Notes
- Move / copy / merge records between collections
- 12-language UI with an in-app language selector

Supports Nextcloud 30–32.
