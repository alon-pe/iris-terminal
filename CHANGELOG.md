# Change Log

All notable changes to the "iris-terminal" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## [0.5.18]

- Change: the repository link points to the new GitHub account: https://github.com/alon-pe/iris-terminal

## [0.5.17]

- Fix: in the Data Inspector, a value that is **JSON text** (an array item or a property holding `"{...}"`, like `b={"a":"{\"test\":1234567}"}` or the items of `out.db.%Get("Portfolio.participants")`) can now be opened: its ⋯ / right-click menu has **Open JSON as Entry** (a new entry with that JSON as a tree, listed under the entry it came from) and **Open JSON as JSON**. Copy Path inside it gives ObjectScript that reaches it: `{}.%FromJSON(out.db.%Get("Portfolio.participants").%Get(0)).eventData`.

## [0.5.16]

- New: **^ Global Watch** on the left of the status bar opens **IRIS: Open Data Inspector - Global Watch** (the WB tab). Setting `iris-terminal.globalWatch.statusBar` hides it.
- Change: in the WB tab, **{ } Node as JSON**, a row's **JSON** tag and the details' **{ } JSON** open the node in the **Global viewer** (the window Global Watch's Node as JSON opens; read again from the server, with the tab's login). The toolbar's **{ } JSON** (the whole result, as read) still goes to the Data Inspector.

## [0.5.15]

- New: **IRIS: Open Data Inspector - Global Watch** — the WB screen *WBGlobalWatch* as an editor tab. Asks for the server and the encoding, then opens with its own hidden session (one tab per server). Works like the WB screen: tabs across the top (one global each, `+`, Open ref opens a node in a new tab), namespace, the global without `^` if you like, Show / More / Refresh / ?, the pattern and value filter, tree or Lines, Find, Pieces, 8-bit Hebrew, Highlight changes, Copy (zw), the details of a row (Copy ref / value / as zw, Open ref), and JSON (`{ } JSON`, Node as JSON) opened in the Data Inspector. Follows the color theme; saves nothing. The Global Watch panel is unchanged.

## [0.5.14]

- New: **Global Watch value filter** — the WB Global Watch filter on values, after `=`: `^mtemp(,400)=["abc"`, `^LRTAB(69,300:400)=$P1="B"`, `=$P2={"",0}`, `=$P2'["abc"`, `=$P3=$P5:$P9`, `=$P1>100`, `=$P3<$P4`, `=+$P4=0`, `=($P3<$P4)&&($P5=2)` (`&&` `||` `!` `( )`). The same rules and messages as WB (a number matches 05 and 5.0 too); `$P` uses the delimiter beside **Split values by**. Runs on the server; at most 500,000 values are checked. Described in words under the field and in the watch header; the **?** help has a Value filter section.
- New in Global Watch, from WB: a **tree** (opens to the pattern's level, ⊞ / ⊟, opened nodes stay open across refreshes) or **Lines**; a **details** panel on click (full reference, whole value, pieces with the filter's pieces marked, old value, Copy ref / Copy value / Copy as zw / Watch node / Value as JSON / Node as JSON); **Find** with ▲ ▼ and n/m (Ctrl+F); **Copy zw** per watch; control characters shown as visible symbols; **CUT** *length* on long values.
- Change: WB's limits — 1,000 nodes per watch at first, **More** doubles it up to 50,000 (was 500 + 500); values cut at 20,000 characters (was 4,000); a read also stops after about 800,000 characters.
- Fix: a node was marked **removed** when the previous read had stopped at the node limit (it was only past the end of that read). Removed is now marked only when both reads were complete, and nodes past the end of a stopped read are not marked new.

## [0.5.13]

- Fix: **Ctrl+Alt+R put the cursor nowhere** in the Fill-in tab (since 0.5.11 the tab is always loaded, and VS Code focusing it took the cursor out of the field): it is in the first field again, ready to type.
- Fix: **Run in the Fill-in tab after its terminal was closed** said "✓ Ran in ..." though nothing was sent. A closed terminal is no longer used; with no IRIS terminal open, Run asks for the server (a terminal opens) and then the namespace, with the one it ran in before preselected. The header stops naming a closed terminal.
- Change: clicking the **IRIS Fill-in** tab yourself shows the empty box (code that ran is in History). A snippet being edited and text typed in the empty box that has not run stay. Ctrl+Alt+R and the list still open it with their code.
- The header's link is now called **change terminal** (it picks the IRIS terminal Run sends to).

## [0.5.12]

- Change: the Fill-in History keeps at most **10** entries (the oldest go first). Favorites are not counted and are never dropped.

## [0.5.11]

- New: **the Fill-in tab is always there.** Empty, it is a box to paste or type code into and **Run** (Ctrl+Enter); code with variables shows its fields first. The header says which terminal it runs in, with **change**; code put in the tab goes to the terminal it last ran in (or the only one / the one you pick). After a run the code stays, to run again with other values; **Clear** empties the box (it replaces Cancel). **Esc** goes back to the editor and keeps what is in the tab. Ctrl+Alt+R is unchanged.
- New: **Favorites | History | Snippets** on the right of the Fill-in tab. History keeps code run from the Fill-in tab only (not what Ctrl+Alt+R runs straight away, not what was cleared), one entry per code with the values it ran with last; hover shows all of it; click loads it into the box, **▶** runs it again (switching to its namespace first), **☆** favorite, **+** save as snippet, **×** delete, **Clear history** (asks; favorites stay). Up to 10 entries plus favorites, the same in every workspace. Snippets: click loads, ▶ runs.
- Version note: 0.5.10 was an earlier build that was withdrawn (back to 0.5.7 on Nov 22); this follows 0.5.9.

## [0.5.9]

- New: **Global viewer.** Show as JSON (hover link / right-click in the editor) now opens a tab with the global as a tree instead of a JSON document: values in the global's order, a node's own value at the top, and a value that is JSON (`{"data":{...}}`) tagged and opened up in the tree. **Open alone** / **Open JSON** on a node opens it (or the JSON in it) in its own tab; the name and each subscript at the top go to that level; **Refresh**, **Open as JSON** (the document), Tree / JSON, filter (inside JSON too), Expand / Collapse all; a side panel with the selected node's path (Copy path), its value split on `*`, or its JSON. Follows the VS Code color theme. The terminal is unchanged.
- Removed: the 0.5.8 JSON document's Refresh / Open alone links (the viewer has them); Open as JSON in the viewer gives a plain JSON document.

## [0.5.8]

- New: **Show a global as JSON, from the editor.** Hover a global's name or a subscript and click **Show … as JSON**, or right-click > **IRIS: Show Global as JSON**. A subscript that is a variable (`^mtempTest(var)`) asks for its value first (prefilled from a paused debug session). Opens as a read-only JSON document with a **Refresh** button (tab toolbar and first line) and an **Open … alone** link above every node that has nodes below it. Read over Global Watch's hidden connection, so nothing is typed into a terminal. Settings: `iris-terminal.globalJson.maxNodes` (5000), `iris-terminal.globalJson.maxValueLength` (4000), `iris-terminal.globalJson.hover`.
- The terminal is unchanged from 0.5.7 (Ctrl+Click works as before).

## [0.5.7]

- Fix: **`set` typed at the IRIS Debug prompt (or in the Debug Console / Watch) did not change a variable that already had a value** on some servers: `s JOBSHOWFF=555` left it at 123. The server answered the debugger's set with "success" and changed nothing, and the debugger only checked that the variable *had* a value, not that it had the *new* one. It now checks the new value and, when it is not there, runs a real `SET` (as it already did for a variable with no value, which is why the red box worked). When neither way reaches the variable it says so (`amount is still 25000: ...`) instead of showing the old value as if it were set.

## [0.5.6]

- Change: **`zw NAME` runs the real `zwrite`** on the server, so its output is exactly Caché's / IRIS's (`zw grid` after `set grid(123)=123` prints `grid(123)=123`; after a `kill`, nothing). Only a class method's private variable, which a command run from the debugger cannot see, is read node by node instead (same lines). Something undefined prints nothing (0.5.5 printed `x=<UNDEFINED>`).
- Change: errors of commands typed in the IRIS Debug terminal read like Studio's output window: `w grid - Error <UNDEFINED>`.
- New: **our own red box at a stop on `<UNDEFINED>`**, in an **IRIS Debug** tab of the bottom panel that comes to the front (and is only there while a value is wanted): the stopped line, the error, `NAME =` with a one-line field ready to type in, Set and run line again (Enter), Add to Watch, Stop. The line is marked red and the variable underlined; VS Code's own red notice is left out. This is the new default (`iris-terminal.debug.onUndefined`: `panel`); `editorField` (0.5.5) and `inputBox` (0.5.4) remain.

## [0.5.5]

- Fix: **`zw` of an array printed `grid: <UNDEFINED>,...`** when the array itself has no value (only nodes under it). `zw NAME` now walks it with `$QUERY`, as zwrite does, and prints every node: `zw grid` all of `grid(...)`, `zw grid(gn)` the nodes under `grid(gn)` (with `gn` worked out); in the paused frame, so private variables too; globals as well (`zw ^g(1)`). Up to 300 lines.
- New: **at a stop on `<UNDEFINED>` the value is typed on the line**: VS Code's red error box stays under the line, and a small one-line field opens right on the variable (VS Code's own inline field, the one F2 / Rename uses). Enter sets the value and runs the line again, Esc leaves the program paused (F2 on the variable opens the field again); a refused value shows as a message on the line. Nothing in the file changes: while the program waits for the value, the field's Enter sets the variable instead of renaming. This is the new default (`iris-terminal.debug.onUndefined`: `editorField`); `inputBox` is the field at the top of the window from 0.5.4.

## [0.5.4]

- Change: **a stop on `<UNDEFINED>`** shows VS Code's red error box under the line again (as in 0.5.0), with the variable underlined, and asks for the value in a **one-line field at the top of the window** (no more multi-line text area): Enter sets it and runs the line again, buttons Add to Watch and Stop, a refused value is shown in the field, Esc leaves the program paused. This is the default (`iris-terminal.debug.onUndefined`: `inputBox`); the box under the line stays available as `inline`. A field inside the red box is not possible in the regular VS Code (extensions cannot add to its error box; a box of their own in the editor is a proposed API, Insiders only).

## [0.5.3]

- New: **the IRIS Debug terminal**, an output window like Studio's. It opens with the debug session (one terminal, reused): the program's output as it runs, where and why it paused (`■ stopped on an error at zMonthly+3^Loan.Calc.1`), and while paused a prompt `USER (paused)>` that takes the Debug Console's commands (`set`, `w`, `zw`, others through `$XECUTE`; Up / Down for earlier ones, Ctrl+C drops a line). *IRIS: Show Debug Output* opens it again; setting `iris-terminal.debug.outputTerminal`.
- Fix: **the debugger asked for a password the terminal already had.** Before looking at the terminal's password it asked the InterSystems extension for the server's connection, and that call can bring up the InterSystems sign-in. Now the server's settings and the terminal's password come first (settings.json, typed earlier, an open terminal, the terminal's saved one, Server Manager without asking); the InterSystems extension is only asked for the address of a local folder that has none in the settings, without signing in. Server names in an isfs address in lower case find the password saved under the name as written in the settings. A typed password is offered to be remembered with a question at the top (it was a message in the corner, easy to miss), and is then shared with the terminal; a saved one the server rejects is replaced.
- Change: **the box at a stop on `<UNDEFINED>`** (the comment box, which is what the regular VS Code shows) now has the designed parts in order: the title *Stopped on an undefined variable*, the error, *The variable **rate** has no value on this line...*, the field `rate =`, the three buttons, and the Debug Console command. The line is marked red and the variable underlined until the program goes on. The message about adding `enable-proposed-api` to argv.json is only shown in VS Code Insiders: proposed APIs (the compact box) are not available in the regular VS Code, so there it only misled.
- Fix: **Set Value ran an expression twice** (once to check it, then again by the server), so `$i(^Counter)` counted twice and a method with side effects ran twice. A plain value is now sent as the value already worked out.

## [0.5.2]

- Change: the box at a stop on `<UNDEFINED>` is now one compact box under the line, as designed: the error, `NAME =` with a one-line field, **Set and run line again** (Enter), **Add to Watch**, **Stop**; Esc closes it. VS Code's red error notice is no longer shown next to it. This box needs `"enable-proposed-api": ["alonpe.iris-terminal-bridge"]` in VS Code's `argv.json` (*Preferences: Configure Runtime Arguments*) and a restart, because it uses VS Code's proposed *editor insets*; a one-time message offers to copy the line and open the file. Without it, the comment box is used, now with the error's text in its title and the same three buttons.
- `package.json` now has `"enabledApiProposals": ["editorInsets"]`. The Marketplace does not accept extensions with that line; remove it (the comment box is then always used) before publishing there.

## [0.5.1]

- Change: at a stop on `<UNDEFINED>` the value is now typed **in the editor**, in a box right under the line (below the red error notice), with **Set and Continue** (`Ctrl+Enter`), **Set (stay paused)** and **Cancel**. The box at the top of the window is still there as `iris-terminal.debug.onUndefined: "inputBox"` (`"off"` asks nothing). This setting replaces `iris-terminal.debug.promptOnUndefined`.
- Fix: the debugger asked for a password that was already known. It now uses the password of an open IRIS terminal of that server (also one that was only typed there), and asks the InterSystems Server Manager properly: the first time, VS Code asks whether this extension may use that sign-in. A password that still has to be typed can be remembered in Secret Storage (shared with the terminal).
- Change: a routine's row in the Call Stack is named the way the server names the place (`SetGrid+2^WBLRSHOWFF` instead of `+52`).
- Fix: the error's text is no longer printed a second time in the Debug Console when the program's own output already had it.

## [0.5.0]

- New: **a debugger**, in VS Code's normal debug screen (toolbar, Variables, Watch, Call Stack, Breakpoints, Debug Console), for classes and routines. Start it with the **Debug** link above a label or a ClassMethod (named **Debug (Terminal Bridge)** while the InterSystems extension shows its own Debug link; a one-time message offers to hide theirs), with `F5`, or from a `launch.json` (`"type": "iris-terminal"`).
  - **Set Value on a variable that has no value yet**: add it to Watch (it shows `<UNDEFINED>`), right-click > Set Value, continue. Set Value also works in Variables, on one subscript of an array too.
  - **The Debug Console takes ObjectScript commands** while the program is paused, like Studio's output window: `set A="123"`, `w A`, `zw`, `zw A,B`; other commands (`kill`, `do`, `set ^global=`) run through `$XECUTE` (globals and public variables, not a method's private variables). `halt`, `goto`, `quit`, `break`, `zn` are refused. What the program writes shows there as it runs.
  - **A stop on `<UNDEFINED>` asks for the variable's value**, sets it and continues.
  - **IRIS: Show Debug Log**: the sign-in and every command / answer exchanged with the server's debugger (`iris-terminal.debug.trace`).
  - Settings: `iris-terminal.debug.lens.enabled`, `iris-terminal.debug.stepGranularity`.
- Built on the debug adapter of the InterSystems ObjectScript extension (MIT License; see THIRD_PARTY_NOTICES.md). The extension package now includes the libraries it needs (`ws`, `@xmldom/xmldom`, `@vscode/debugadapter`).
- `node scripts/debug-selftest.js` runs the debug adapter against a simulated server (after `npm run compile`).

## [0.4.2]

- Fix: on servers whose lock list names the owner column `Pid` (instead of `ProcessClient`), the owner process was not recognized: **Remove all for process** was disabled ("The owner is not a local process") and OS user was empty.
- New: a **Routine** column on the Locks page (where the owner process is, e.g. `+25^%ZWMESMANL`), when the server gives it; it can be searched too.
- Fix: the System column no longer shows "0" for local locks.

## [0.4.1]

- New: **Switch user...** on the Locks page: sign in as the server's own user, a user you signed in with there before, or another one (username and password). The page reconnects as that user and remembers the choice for the server; a typed password is kept in memory until VS Code closes. If a password is rejected (for example one that rotates), it asks for the current one right away and connects again.
- Change: the process id of a lock is read on the server side too, so **Remove all for process** is offered whenever the owner is a process. The session pane shows the columns and the first row the server returned, as they came back.

## [0.4.0]

- New: **IRIS: Manage Locks** - a server's lock table in an editor tab, over its own hidden session (like Global Watch): Owner, OS user, Mode, Reference, Database, System; waiting locks and the processes blocking them are marked. **Remove** and **Remove all for process** (with a second click to confirm), then a short message says what was removed. Search across all columns or chosen ones, Refresh, Auto-refresh every N seconds (10 by default; Refresh restarts the count), and a read-only pane with what the session ran. **Close session** (or closing the tab) ends the session.

## [0.3.2]

- Change: a `QUIT` in a dot block under a `FOR` (`f i=1:1:5 d` + `.if x>10 quit`) now becomes `CONTINUE` inside the FOR's braces (`f i=1:1:5 { ... if x>10 { continue } ... }`) instead of wrapping the block in `do { ... } while 0`. Same meaning, reads like code written with braces. `do { } while 0` is still used where there is no loop to continue (a dot block under an `IF`).
- Fix: a `QUIT` that ends a FOR on its own line inside a dot block (`.f j=1:1:3 q:j>2  w j`) no longer made the whole block a `do { } while 0`.
- Fix: a dot block under a plain `D` with no FOR / IF in front (`w 1 d` + `.w 2`) became bare braces `{ ... }`; its lines now simply follow.

## [0.3.1]

- Fix: with `iris-terminal.dataInspector.openIn` set to `floating`, the Data Inspector showed in column 2 for a moment, then moved to its floating window and lost what it had just opened (moving reloads the page). It now opens straight in a new floating window, with the capture in it, and focus goes back to the terminal.

## [0.3.0]

- New: **runtime errors are links.** Ctrl+Click `<UNDEFINED>zGetData+3^My.App.Cls.1 *x` (or any `label+offset^routine`) in the terminal to open the INT code that ran exactly at that line, on the terminal's server and namespace. Without a kept INT, the class method opens at the line it most likely is.
- New: **IRIS: Disconnect Terminal** (right-click the terminal tab) drops a hanging connection right away. **IRIS: Reconnect Terminal** now also works while a hanging connection still counts as connected (it used to do nothing then).
- New: setting `iris-terminal.dataInspector.openIn` - `floating` opens the Data Inspector in its own window. Once open, it stays where it is (a column you moved it to, or its window) instead of being moved back to column 2 on every capture.
- Fix: **Send to Terminal / Run in Terminal with old-style code.** Joining lines into one changed what braceless `FOR` / `IF` and dot blocks did (`f i=1:1:3 s x=i` + `w x` wrote x three times). They are now rewritten with braces first; a dot block with a `QUIT` becomes `do { } while 0`. A braceless `ELSE`, `$TEST` and labels at the start of a line are pointed out in the Fill-in tab before anything runs. Dot lines (`..w x`) are no longer taken for `..Property` references to fill in.
- Fix: with `iris-terminal.sslMode` set to `require`, a slow TLS server (no answer within 4 seconds) fell back to unencrypted Telnet. It now fails instead, as `require` says.
- Fix: the username / password were typed whenever the output said "login:" / "password:", also long after logging in - so a program asking for a password could get yours typed in, or it was taken for a failed login and your saved password deleted. They are only typed while logging in now.
- Change: the Data Inspector's captures are kept in a file in the extension's storage folder instead of VS Code's global state (which every VS Code window loads at startup). Existing captures move there by themselves.
- Build: `media/globalViewer.html` and `media/globalWatch.html` (the page sources) are back in the repository, and `scripts/embed-media.js` now stops with an error when one is missing instead of silently keeping an old generated page.
- Docs: the settings example in the README was missing its closing ``` so the Run in Terminal section showed as code.

## [0.2.6]

- New: **Open Branch as JSON** in the Data Inspector row menu (**⋯** / right-click) on a branch: opens that branch, formatted, in a read-only JSON editor, like **Open as JSON** above the tree but for the row you clicked, whatever is selected. Not shown on a single value.

## [0.2.5]

- Renamed: the **Global Viewer** is now the **Data Inspector**, since it shows zw output and JSON as well as globals. Captures saved by an earlier version carry over. The command is now **IRIS: Open Last zw Output in Data Inspector** (same id, so existing keybindings keep working).
- New: **Globals | JSON chips** above the sidebar tree replace the Tree | List switch (the flat List view is gone). Off by default, so everything shows; one at a time, like radio buttons; click the lit one to turn it off.
- New: **row menu** in the tree (**⋯** on hover, or right-click), replacing the Copy / Copy path buttons: Copy Branch (Copy Value on a value), Copy Minified, Copy Key, Copy Path, Expand / Collapse Branch, Open Branch as Entry.
- New: **Open Branch as Entry** adds a branch as its own entry, listed under the entry it came from - the same as zw'ing that path at the prompt, but cut from the capture you are looking at, so nothing is run again.
- Changed: **Collapse all** above the tree keeps the top level open instead of closing everything.
- Build: `media/globalViewer.html` is now really in the repository (0.2.3 said so, but it was never added), and `scripts/embed-media.js` inserts `src/valueTree.ts` into the page at `{{VALUE_TREE_JS}}`, so the page and the extension share one copy again. This also brings 0.2.4's `zw` expression fix into the page's copy.

## [0.2.4]

- Fix: `zw` of an expression (`zw out.lifeInsuranceExemptions`, `zw obj.%Get(0)`) prints only the value, without `name=`, so the viewer showed it as "(other output)". The expression from the command is now its name, and a dynamic array / object opens as a tree with paths from it (`out.lifeInsuranceExemptions.%Get(0).ID`).
- New: **property chains in a command line are clickable.** Hovering `out` links `out`; hovering `lifeInsuranceExemptions` in `out.lifeInsuranceExemptions` links the chain up to there (it types `zw out.lifeInsuranceExemptions`). Method calls end a chain, since zw would run them - except read-only ones with literal arguments: `%Get(0)`, `%Size()`, `%IsDefined("x")`, `%GetTypeOf`, `%ToJSON()`, `%ClassName()`, `%Id()`.

## [0.2.3]

- New: **JSON values in the Global Viewer** open as a tree (with a **Pieces | JSON** switch per entry): Copy a value or a branch, **Copy path** (ObjectScript such as `{}.%FromJSON(^g("x")).data.ID`), filter keys and values, expand / collapse all, and **Open as JSON** (the selected branch, formatted, in a read-only JSON editor).
- New: **Ctrl+Click any row of a zw output** (also a wrapped row of a long value) opens the whole output as one viewer entry: dynamic objects, JSON strings, local arrays (subscript levels) and an object's zw dump (sections and properties), opened on the variable of the clicked row. `w obj.%ToJSON()` output too. `zw ^global` rows still open as global captures.
- New: **IRIS: Open Last zw Output in Global Viewer**.
- New: **Ctrl+Click a variable or global in a command you ran** (the `USER>...` line): a variable types `zw name` at the prompt and opens the result in the viewer; a global writes only that node's value and opens it (JSON or pieces). Only at an empty prompt. The command line as a whole is no longer opened as if it were a global.
- New: **long lines** (over 2,000 characters, where VS Code gives no links at all, e.g. a big JSON printed by `^%G` or `zw`) can be Ctrl+Clicked anywhere: a long data line is cut into pieces exactly where the terminal wraps it (it looks the same), and any piece opens the whole line. Setting `iris-terminal.longLineLinks`.
- New: **Pin to compare** compares two trees key by key (changed / missing keys marked, *Only differences*).
- Fix: Ctrl+Click on a global line whose value is printed as is (not as one quoted string) turned every `""` in it into `"`, so JSON with empty strings (`"className":""`) arrived broken. Only a value that is one whole quoted string (zw's `"abc""def"`) is unquoted now; anything else is kept exactly as printed.
- Build: `media/globalViewer.html` (the viewer page source) is in the repository again; it was missing, so only the generated `src/globalViewerHtml.ts` existed. The value-tree code is one source, `src/valueTree.ts`, used by the extension and inserted into the page at build time.

## [0.2.2]

- Change: after **Edit code** on a snippet, **Save** and **Cancel / Esc** go back to the Snippets tab with that snippet selected (they used to go to the editor). **Save and run** still ends in the terminal.

## [0.2.1]

- Fix: the Snippets tab's tab width had no effect on code indented with spaces (the usual case for server documents). Every 4 leading spaces now count as one indentation level, like a tab, and are drawn at the chosen width.
- Change: **Tab Width** is a submenu (right-click a snippet, or the new dropdown in the Snippets tab's title bar) with 1 / 2 / 3 / 4 spaces and a check on the current one, instead of a pick list.

## [0.2.0]

Fill-in and snippets release (everything from 0.1.45 to 0.1.48): kills on globals shown before running, edit mode in the Fill-in tab, snippets with the Snippets tab, namespace picked when a snippet runs.


- New: in the Snippets tab (hover and code lines) a tab is shown **1 space wide** by default, so indented code no longer wraps as much. Right-click > **Tab Width...** (or the "..." menu of the tab) switches between 1, 2, 3 and 4 spaces; setting `iris-terminal.snippets.tabSize`. Display only: the saved code keeps its tabs.

## [0.1.47]

- New: **Snippets tab redesigned.** Each row shows what the snippet needs (`fill in: customerId · .outSearch` / `runs as is`) and a ⚠ icon with `kills ^g(id)` when it kills a global. The arrow shows its first 5 lines of code (longer ones end with "… N more lines - open the code"). The hover shows the full code in color with Run / Edit code / Rename links.
- New: **double-click** a snippet (two clicks within half a second) or press **Enter** to run it; **F2** renames, **Del** deletes; row icons for Run, Edit code, Rename, Delete.
- New: **Edit code** opens the snippet in the Fill-in tab's edit mode with **Save** (Ctrl+S) and **Save and run**.
- New: **+** in the Snippets tab (and "IRIS: Save Selection as Snippet") saves the editor's selection as a snippet directly.

## [0.1.46]

- New: **Snippets tab** in the bottom panel: every saved snippet, its code on hover, **▶** to run, right-click to rename / delete. ("IRIS: Run Snippet..." still works.)
- Change: **the namespace is chosen when a snippet runs, not when it is saved.** After the terminal is chosen, a list of the server's namespaces opens with the terminal's current one first (Enter = no `zn`); another one is switched to with `zn` in the same line. The list is read once per VS Code session over a short hidden connection; a name can also be typed.
- Change: Save as snippet only asks for a name. A namespace stored by 0.1.45 is ignored.

## [0.1.45]

- New: **kills on globals are shown before running.** Code with `kill` / `zkill` on a global (also inside the label / method that *Run in Terminal* calls) always opens the Fill-in tab, even with nothing to fill in. The target is marked with a light dotted underline, and a line next to Run / Cancel says `Running will kill ^g(i)` (or `the whole global ^g`), as written; values you fill in are shown. `kill @x` is listed as indirect; `^||x` is ignored.
- New: **✎ Edit** in the Fill-in tab: edit the code itself (filled-in values already in it). Enter = new line, Run / Ctrl+Enter = run, Esc = drop the edits. ✎ Done (or Run, when the edit added a variable) goes back to the fields for the new code.
- New: **Save as snippet** and **IRIS: Run Snippet...**: keep code with its variables (no values), optionally with a namespace; run it later on any terminal through the Fill-in tab. Rename / delete from the list.
- New: **Ctrl+Enter** runs from anywhere in the Fill-in tab.

## [0.1.44]

- New: **Run in Terminal / Send to Terminal now follow the editor's server and namespace.** A terminal of the editor's server that is already on the editor's namespace is used; otherwise a terminal of that server is switched there with `zn "NS"` in the same line; if there is no terminal for that server one is opened (on the editor's namespace, encoding remembered per server) and the code is sent once it is ready. Previously you got "no IRIS terminal is open" or the code ran in whatever namespace the terminal happened to be on.
- Fix: in `.int` / `.mac` labels, `&name` (by reference) and `*name` (output) in the signature are passed as `.name` (`do Label^RTN(.out)`) instead of `name`.

## [0.1.43]

- New: **Run in Terminal** link next to *Debug | Copy Invocation* above every label (`.mac` / `.int`) and `Method` / `ClassMethod` (`.cls`). It builds the call - `set status=$$Label^ROUTINE(args)` for a function, `do Label^ROUTINE(args)` for a subroutine, `set status=##class(Pkg.Class).Method(args)` / `do ##class(...)...` for class methods (instance methods ask for a variable, `%New()` or `%OpenId(id)`) - and sends it through the normal Fill-in step. A label is a function when its body has a `quit` / `return` with a value. Setting `iris-terminal.runLens.enabled` turns the link off.
- Change: the extension now loads when an ObjectScript file is opened (`onLanguage:objectscript`, `-class`, `-int`) so the link is there without using a command first.
- Change: **one "Send to Terminal"** instead of Send and Send-and-Run. It always presses Enter; the Fill-in step is the review. `iris-terminal.sendSelection` stays registered as an alias so keybindings keep working.

## [0.1.42]

- Fix: **Send to Global Watch** with only the global's name selected (a double-click) sent the whole reference with its subscripts. Now what you select is what you get: `mtempTest` -> `^mtempTest`, `mtempTest(` -> `^mtempTest(`, `^g("a","b",` -> `^g("a","b",`. With nothing selected (just the cursor in the reference) it still sends the whole reference.

## [0.1.41]

- Change: the Global Watch filter syntax help is no longer printed under the field; a **?** button next to *Add watch* opens it as a popover (click elsewhere or press Esc to close). The field itself stays as simple as before.
- Change: **Send to Global Watch** with only the first part of a reference selected (from `^` or the name to somewhere inside the subscripts) now sends just that part: selecting `^g("a","b",` sends `^g("a","b",` (everything below that node). Cursor only or the whole reference selected send the whole reference (selecting just the name changed in 0.1.42).

## [0.1.40]

- New: **filters on subscripts in Global Watch patterns.** Per slot: `2:5` / `:5` / `2:` (number range), `>2 >=2 <5 <=5`, `["out` (contains), `'["out` (does not contain), `"ab"*` (starts with), `]"abc"` (sorts after), `'="x"` (is not), `?3N` (ObjectScript pattern match) and lists `{"abc","bbb",7,2:5}`. Example: `^mtempTest(2:5,,["out"`. The field describes the pattern in words while you type.
  - Filtered watches stop after scanning 200,000 subscripts and say so in the watch.
- New: a namespace can lead the reference: `^["ACC"]g(...)` or `^|"ACC"|g(...)`. Pasting one into the field selects that namespace in the dropdown.
- New: **IRIS: Send to Global Watch** (right-click in an ObjectScript editor). Finds the global under the cursor / in the selection (adds `^` to a double-clicked bare name, ignores `label^routine`, `$$^routine`, `do ^routine`), takes the editor's server and namespace (`isfs://server:NS/...` or `objectscript.conn`), opens Global Watch on that server's tab (connecting if needed), selects the namespace and puts the global in the field. It does not add the watch or read anything.
- Build: the pattern parser is one source (`src/patternSyntax.ts`) used by the extension and, transpiled by `scripts/embed-media.js`, by the Global Watch page.

## [0.1.39]

- New: **Global Viewer redesigned** (fixes the grid-view cards whose delimiter dropdown, Original/Flipped button, time and x spilled outside the card). Entries now live in a sidebar with one wide detail pane next to it, so nothing can overflow.
  - The sidebar has a **Tree | List** switch: Tree groups by server > global > subscripts (with expand / collapse all), List is flat, newest first. The choice, the selected entry, the pinned entry and which branches are open are remembered.
  - **Pin to compare**: pin an entry, select another and see them side by side with differing pieces highlighted (a new Ctrl+Click capture is compared with the pinned one straight away).
  - Clicking the same global again keeps each capture (shown by time), so you can see how it changed.
  - The old List / Grid / Expand all / Collapse all buttons are gone; everything else (delimiter, Original/Flipped, piece search, Hide empty, Copy, Move to new window, Keep open, Clear all) is still there, now per entry in the detail pane. Colours follow your VS Code theme.
- Build: the viewer page is `media/globalViewer.html`, embedded at compile time into `src/globalViewerHtml.ts` (same as Global Watch).

## [0.1.38]

- New: Global Watch has a **Highlight changes** switch in the toolbar (on by default, remembered). Turn it off to just see the current data after every refresh: no *new* / *changed* / *removed* marks, no old values, and nodes that disappeared are simply gone.

## [0.1.37]

- Fix: the **Global Watch** tab could show "An error occurred while loading view: iris-terminal.globalWatch". The tab's page is now built into the extension itself instead of being read from a separate `media` file, and if something else ever stops it from starting, the tab shows the actual reason.
- Build: `npm run compile` now also generates `src/globalWatchHtml.ts` from `media/globalWatch.html` (via `scripts/embed-media.js`).

## [0.1.36]

- Fix: the extension could not be installed on VS Code older than 1.108 ("not compatible with the current version of Visual Studio Code"). It now installs on VS Code 1.95 and newer (compiled against the 1.95 API, so nothing newer is used).

## [0.1.35]

- New: **Global Watch** - a bottom-panel tab (command *IRIS: Open Global Watch*) that watches globals on a server through its own hidden connection, with one tab per server.
  - Pick a namespace per watch (the list comes from the server, the same call *Switch Namespace* uses) and type a global or a subscript pattern: `^g`, `^g()`, `^g(,)`, `^g("x")`, `^g("x"`, `^g("x",`, `^g(,,"out")`.
  - Nothing is read until you press refresh or turn Auto-refresh on (off by default; seconds box, default 10; paused while the tab is hidden). Changed / new / removed nodes are highlighted.
  - A missing global (or one you killed) is shown as such and keeps being watched.
  - Split values by `*` `^` `|` `~` or another delimiter, collapsible JSON values, at most 500 nodes per watch with *Show more*.
  - Disconnect with the plug button or by closing the server's tab. Watches are remembered; connections are not (a restored tab shows Reconnect).
  - New command *IRIS: Global Watch - Show Last Query* prints the ObjectScript that was sent.

## [0.1.34]

- Change: a chain with method calls such as `outSearch.data.%Get(0).ID` or `cust.GetName()` is now one field as a whole when every call has only literal arguments (numbers / strings), so you can replace the entire value (`55`). To use an object instead, type it with the call, e.g. `[{"ID":5}].%Get(0).ID`. When a call's arguments contain variables (`obj.Method(arg)`), only the object part is asked and the arguments are asked on their own, as before.

## [0.1.33]

- Fix: the **Object** row was always visible in the fill-in tab, even when the code needs no object (for example only `..ClassMethod(` calls). It now only shows for instance methods, properties and `$this`.

## [0.1.32]

- Change: the class file is only read when the selected code contains `..` or `$this`.

## [0.1.31]

- New: `..Method(` / `..Property` / `$this` in code selected from a class file now work at the terminal. The class name and the ClassMethod / Method declarations are read from the file you selected from.
  - `..ClassMethod(` is translated to `##class(Pkg.Class).ClassMethod(` automatically (a method that is not declared in the file is assumed to be a class method; `%New`, `%OpenId` etc. are known class methods).
  - Instance methods, properties and `$this` need an object: an **Object** row appears above the code with a dropdown - *Variable* (type the variable that holds the object), *%New* (becomes `##class(Pkg.Class).%New()`) or *%OpenId* (`##class(Pkg.Class).%OpenId(id)`, with a box for the id). If the object is used more than once it is created / opened once (`set obj=...`) so all uses share it. Leaving it empty keeps `..` as it is and warns that it will fail at the terminal.
  - Code that is not from a class file behaves as before (`..Name` is asked as a field).

## [0.1.30]

- Fix: a by-reference argument (`.outSearch`) now counts as filling in that variable, so later reads of it (`outSearch.data...`) are no longer asked for. If you replace the argument with `.B`, those later reads follow to `B` automatically.

## [0.1.29]

- Change: the fill-in view now opens right away after the terminal is chosen; the quick-input boxes and their title-bar button are gone. Code without variables is still sent immediately.

## [0.1.28]

- Fix: after *Send Selection to Terminal and Run* the focus moves to the IRIS terminal (it stayed in the editor), same as for *Send*.

## [0.1.27]

- Change: *Send Selection to Terminal and Run* no longer shows the preview line; it runs right after the last variable. (The `confirmBeforeRun` setting is removed.)

## [0.1.26]

- Change: the quick-input box is the default again (Enter = next variable, Enter on the last = send / run). A new **preview button** in its title bar opens the fill-in view instead.
- Change: the fill-in view is now a small tab in the bottom panel (no editor split, nothing covered) showing the code with the variables as inline fields. Only the variables are editable; Tab / Enter move on, Enter on the last one sends or runs, Esc cancels. Typed values carry over from the quick-input box.
- Change: only one action per command: *Send* never runs, *Send and Run* shows the preview line (setting `confirmBeforeRun`). The extra "other action" shortcut is gone.
- Removed: the `inputMode` setting and the snippet-style editor from 0.1.24 / 0.1.25.

## [0.1.25]

- Change: Send Selection no longer remembers earlier answers. The quick-input box always starts empty, with the variable's name and the typing examples as its placeholder; the fill-in editor always starts with the original code. (The `rememberValues` setting is removed.)

## [0.1.24]

- New: **fill-in editor** for Send Selection. The selected code opens in a small editor beside yours with every variable as a Tab stop (repeated variables mirror as you type). Tab / Shift+Tab to move, Ctrl+Enter sends, Ctrl+Shift+Enter does the other action (Send vs. Run), Esc cancels; buttons above the code do the same. Switch back to the old one-by-one prompts with `iris-terminal.sendSelection.inputMode`.
- Fix: with more than one IRIS terminal open, Send Selection now always asks which terminal to use (the active one is listed first).

## [0.1.23]

- New: **Send Selection to Terminal** / **Send Selection to Terminal and Run** (editor right-click). Asks for a value for each variable the selected code reads but does not assign; what you type is inserted as ObjectScript (number, string, `[array]`, `{object}`, variable, `.byRef`), empty keeps the original. Understands command abbreviations, translates `$$$OK` / `$$$ISOK` / `$$$ISERR`, asks for other macros and for `$this` / `..Property`.
- New: marketplace icon.

## [Unreleased]

- Initial release
