# 🚀 IRIS Terminal Bridge

[![VS Code Extension](https://img.shields.io/badge/Visual%20Studio%20Code-Extension-blue?logo=visual-studio-code)](https://marketplace.visualstudio.com/)
[![InterSystems IRIS](https://img.shields.io/badge/InterSystems-IRIS%20%2F%20Cach%C3%A9-orange)](https://www.intersystems.com/)

An advanced **Auto-SSL Terminal Bridge** for InterSystems IRIS and Caché. This extension replaces the standard terminal with a smart, context-aware bridge that handles Telnet/SSL handshakes, automatic authentication, and features a built-in **Data Inspector** (globals, zw output and JSON) with BiDi support.

---

## ✨ Key Features

### 🛠️ Smart Terminal PTY
* **Auto-SSL Handshake**: Automatically detects and connects via SSL/TLS (port 23) with a fallback to standard Net sockets.
* **Zero-Touch Login**: Automatically injects credentials from your `intersystems.servers` configuration.
* **Live Namespace Tracking**: The terminal tab dynamically renames itself based on your current `$Namespace` (e.g., `USER>`, `ENSDEMO>`).
* **Legacy Encoding Support**: Full support for **Windows-1255** and **UTF-8**, ensuring Hebrew characters render correctly.
* **Disconnect / Reconnect**: right-click the terminal tab > **IRIS: Disconnect Terminal** drops a connection that hangs right away, instead of waiting for it to time out (the tab stays; Enter or R reconnects). **IRIS: Reconnect Terminal** also works on a connection that hangs but still counts as connected; if output arrived in the last few seconds it asks first, since the IRIS process and its variables end.
* **Runtime errors are links**: `Ctrl+Click` an error location such as `<UNDEFINED>zGetData+3^My.App.Cls.1 *x` or `<DIVIDE>Calc+12^WBLRCALC` (also `zRun+2^Tafnit.App.Run.1` in a stack listing) to open the INT code that ran - `My.App.Cls.1.int`, `WBLRCALC.int` - exactly at that line, on the terminal's server and namespace. When the server does not keep the INT (a class compiled without `k`), the class method opens instead, at the line it most likely is, and a message says so.

### 🔍 Data Inspector (formerly Global Viewer)
* **Terminal Link Provider**: High-speed regex detection for Global references in your terminal. `Ctrl+Click` any global line to inspect it.
* **Sidebar + detail layout**: every global you `Ctrl+Click` is added to a sidebar tree (server > global > subscripts, with expand / collapse all) with the full value and its pieces in a wide pane next to it. Click the same global again later and it is kept as another capture, so you can compare how it changed.
* **Globals | JSON chips** above the tree: off by default (everything shows). Click **Globals** to see only global captures or **JSON** to see only zw output, JSON values and branches; click the other to switch, or the lit one again to show everything. A global whose value is JSON counts as both. A new capture is never hidden: it turns the chips off if it would be.
* **Pin to compare**: pin one entry, select another (or click a new global) and the two are shown side by side with the differing pieces highlighted.
* **Piece Explorer**: Splits global data by `*` (or `^`, `|`, `~`, or any delimiter you type) into numbered pieces, with per-entry piece search, *Hide empty* and a *Copy* button per piece. Up / Down arrows move through the sidebar.
* **BiDi / Hebrew "Flip"**: Specialized logic to handle "Visual Hebrew" (reversed text) often found in legacy Caché systems. Includes smart character swapping for parentheses and brackets.

* **Where it opens**: next to the editor by default, or in its own floating window with the setting `iris-terminal.dataInspector.openIn: "floating"`. After that it stays wherever it is - a column you moved it to, or its floating window - and new captures go there.
* Captures are kept between sessions in a file in the extension's own storage folder (not in VS Code's settings storage, which every window loads at startup). Captures from earlier versions move there by themselves.

### 🌳 JSON values and zw output in the Data Inspector
* **JSON values open as a tree.** When a global's value is a JSON object or array (`^mtempTest("repay")={"data":{...}}`), the viewer shows it as a collapsible tree instead of one long piece. A **Pieces | JSON** switch in the detail pane goes back to the piece view for that entry.
* **zw output.** Run `zw out` (or `zw`, `zw arr`, `zwrite ...`) and **Ctrl+Click any row of its output** - also a row of a long value the terminal wrapped. The whole output opens as one entry: dynamic objects and JSON strings expanded, local arrays as subscript levels (`arr(1,"x")`), and the dump zw prints for an object reference split into its sections and properties. It opens on the variable of the row you clicked. `w obj.%ToJSON()` output works the same way. Lines of `zw ^global` keep opening as global captures.
* **Click a name in a command you ran.** On a command line at the prompt (`USER>k outSearch  set status=$zaccessor.Customer.search(search,.outSearch)`), every variable and every global is its own Ctrl+Click link. Clicking a variable types `zw outSearch` at the prompt for you and opens the result in the viewer (dynamic object as JSON, local array as subscripts, plain value as a value); clicking a global writes just that node's value (`w "^g(1)=",$g(^g(1),"<undefined>"),!`, never the whole global) and opens it the same way, as JSON or pieces. A variable only exists in that terminal's process, which is why it is printed there. This only happens at an empty prompt - never while a program runs or over text you are typing. A property chain is clickable too: each part of `out.data.list` links the chain up to it (method calls end a chain, since zw would run them, except read-only `%Get(0)`, `%Size()` and the like). `$functions`, `##class(...)`, labels and routine references (`label^rtn`, `$$^rtn`, `do ^rtn`) are not links.
* **Long lines.** VS Code gives no Ctrl+Click links at all on a terminal line longer than 2,000 characters. A long line that holds a global or variable with its value is therefore cut into pieces exactly where the terminal wraps it anyway - it looks the same - so Ctrl+Click works anywhere on it and opens the whole line. Copying such a line out of the terminal gets a line break every ~1,900 characters; the viewer's **Copy** has the exact value. Setting: `iris-terminal.longLineLinks`.
* **IRIS: Open Last zw Output in Data Inspector** opens the newest zw output of the active terminal without clicking (no default key; bind one if you like).
* **Row menu in the tree.** Hover a row and click **⋯**, or right-click the row:
  * **Copy Branch** - the branch as formatted JSON (**Copy Value** on a single value).
  * **Copy Minified** - the branch as one line of JSON, e.g. to paste after `set a=` at the prompt. Not shown on a value.
  * **Copy Key** - the key as plain text: `loanPurposes`, `2` for an array item.
  * **Copy Path** - ObjectScript that reaches that node, ready for the terminal or a Fill-in field (`out.data.%Get(0).ID`, `{}.%FromJSON(^mtempTest("repay")).data.liabilityBalance`, `arr(1,"x")`).
  * **Expand Branch / Collapse Branch** - opens everything below the row, or closes it and everything below.
  * **Open Branch as JSON** - opens the branch, formatted, in a read-only JSON editor (like **Open as JSON** above the tree, for this row). Not shown on a value.
  * **Open Branch as Entry** - adds the branch to the sidebar as an entry of its own, listed under the one it came from, as if you had typed `zw schema.properties.loanPurposes` and Ctrl+Clicked it. It is cut from the capture you are looking at, so nothing is typed or read again: it works without a terminal at a prompt, after the variable is gone, and for a global's JSON value. Its name is the ObjectScript path when there is a plain one (`out.data.%Get(0)`), else the path from the entry's name (`schema.properties.loanPurposes`). Not shown on a value.
  * **Open JSON as Entry** / **Open JSON as JSON** - on a value that is JSON text (an array item or property holding `"{...}"`, like `b={"a":"{\"test\":1234567}"}`): that JSON as an entry of its own (listed under the one it came from), or as a JSON document. Paths inside it start with `{}.%FromJSON(...)`, so Copy Path gives ObjectScript that reaches it.
* Above the tree: a filter for keys and values, **expand all**, **collapse all** (the top level stays open: each variable of a zw output keeps its first level showing), and **Open as JSON**, which opens the selected branch (or all of it) formatted in a read-only JSON editor.
* **Pin to compare** works key by key for two trees: one row per key, changed and missing keys marked, *Only differences* to hide the rest.
* The last 30 command outputs of each terminal are kept in memory for this (up to 2 MB each); an output is not sent anywhere until you click it.

### 📌 Productivity Tweaks
* **Auto-Pin (`isfs`)**: Forcefully pins server-side files to your tab bar, preventing "Preview Mode" from closing your work while you navigate.
* **Persistent Sessions**: Retains webview context even when hidden, so your global history isn't lost during your session.

### 👁️ Global Watch
A bottom-panel tab (**IRIS: Open Global Watch**) that watches globals on a server without a visible terminal.

* **One tab per server.** `+ Connect to server` picks a server and encoding and opens a hidden connection to it; the ✕ on its tab or the plug button disconnects. Namespaces are read from the server and chosen per watch.
* **Patterns.** `^g` is the whole global. Empty slot = any value, `"text"` or a number = exact. A closing `)` means exactly that level; without it, that level and everything below. `^g()` level 1 only · `^g(,)` level 2 only · `^g("x")` that node only · `^g("x"` that node and everything below · `^g("x",` everything below, not the node · `^g(,,"out")` level 3 where the 3rd subscript is "out". Text subscripts need both quotes.
* **Filters on subscripts.** Each slot can hold more than a value (the field describes your pattern in words as you type; the **?** button next to Add watch lists everything):
  * `2:5`, `:5`, `2:` number from … to … (both ends included) · `>2` `>=2` `<5` `<=5`
  * `["out"` contains · `'["out"` does not contain · `"ab"*` starts with · `]"abc"` sorts after · `'="x"` is not · `?3N` ObjectScript pattern match (`'?3N` no match)
  * `{"abc","bbb",7,2:5}` any one of the listed values / ranges / prefixes (up to 100)
  * Example: `^mtempTest(2:5,,["out"` = 1st subscript from 2 to 5 and 3rd contains "out", at level 3 and below. `^mtempTest({"abc","bbb"},)` = everything below `^mtempTest("abc")` and `^mtempTest("bbb")`.
  * Filters are applied on the server and ranges / prefixes / exact lists skip straight to the matching subscripts; a contains / pattern filter has to look at every subscript at that level, so a watch stops after scanning 200,000 subscripts and says so (narrow it with a range, prefix or exact value on an earlier subscript).
* **Value filter.** After the pattern write `=` and a rule on the value (the same language as the WB Global Watch page). Only nodes that hold a value can match; at most 500,000 values are checked.
  * `^mtemp(,400)=["abc"` the value contains abc. After `=` the same rules as a subscript: `"abc"` `5` `2:5` `>100` `"ab"*` `'=""` `?3N` `{"A","B"}`. A number matches any number form (`5` also matches `05` and `5.0`).
  * `$P` is a piece of the value, split by the delimiter chosen beside **Split values by**: `=$P2="abc"` · `=$P2=5` · `=$P2={"",0}` (empty or 0) · `=$P2["abc"` / `=$P2'["abc"` (no `=` before `[`) · `=$P3=2:5` · `=$P3=$P5:$P9` (from piece 5 to piece 9) · `=$P1>100` (also `<` `<=` `>=`) · `=$P4'=""` · `=$P2]"M"` · `=$P2?3N`.
  * Two pieces: `=$P3<$P4`, `=$P1=$P6` (`=` `'=` `<` `<=` `>` `>=` `[` `'[` `]` `']`). As a number: `=+$P4=0` (like ObjectScript `+`: empty and text are 0).
  * Combine: `=($P3<$P4)&&($P5=2)` — `&&` (or `&`), `||` (or `|`), `!` (or `'`), `( )`. Example: `^LRTAB(69,300:400)=$P1="B"`.
  * The filter runs on the server, as part of the read; nothing you type is run as code (only quoted text, numbers and checked `?` patterns go into it). Changing the delimiter reads the watches that use `$P` again.
* **Namespace in the reference.** `^["ACC"]g(...)` (or `^|"ACC"|g(...)`) uses that namespace; pasting one into the field selects the namespace in the dropdown and keeps just `^g(...)`.
* **Send to Global Watch from the editor.** Right-click in an ObjectScript editor (or run **IRIS: Send to Global Watch**) with the cursor inside a global reference, or with a global name selected (a double-click selects `mtempTest` without the `^`; the `^` is added, never doubled). Global Watch opens on that editor's server (`isfs://server:NS/…` or the workspace's `objectscript.conn`), connects if needed, selects the namespace and puts the reference in the global field with the cursor there. **Nothing is added or read**: edit the subscripts / filters, press Enter to add, ⟳ to read.
  * Subscripts that are plain literals are kept (`^mtempTest(1,"abc")`); variables and expressions become empty slots (`^mtempTest(id,"abc")` → `^mtempTest(,"abc")`). With just the cursor in it (nothing selected) the whole reference is copied as written, so a closing `)` means that level only - delete it to also see everything below. **What you select is what you get**, as long as the selection starts at the `^` or the name: selecting just `mtempTest` sends `^mtempTest` (the global), `mtempTest(` sends `^mtempTest(`, and `^g("a","b",` sends `^g("a","b",` (everything below that node, not the node itself). A selection that is only part of the name, or only inside the subscripts, falls back to the whole reference.
  * Routine calls are recognised and refused: `label^routine`, `$$^routine`, `$$label^routine`, `do ^routine`, `goto ^routine`, `$text(^routine)`. `^||x` (process-private) cannot be watched from another connection. An explicit namespace in the reference (`^["ACC"]x`) wins over the editor's namespace.
  * No default shortcut is assigned; bind **IRIS: Send to Global Watch** in Keyboard Shortcuts if you want one.
* **Nothing is read until you ask.** Press ⟳ or switch **Auto-refresh** on (off by default, every 10 seconds by default; polling pauses while the tab is hidden). Changed, new and removed nodes are highlighted until the next refresh.
* A global that does not exist (or was killed) is reported and keeps being watched; it appears when it is set again.
* **Highlight changes** (switch in the toolbar, on by default): marks nodes that are new, changed or removed since the previous refresh. Turn it off to see only the current data on every refresh.
* **Tree or Lines.** The tree opens down to the pattern's level (and to what changed); ▸ opens a node, **⊞ / ⊟** expand / collapse a whole watch, and what you opened stays open across refreshes. **Lines** shows `zw`-style lines. A node with more than 500 children (or more than 2,000 lines) shows the first ones and **Show all**.
* **Details.** Click a node: its full reference, the whole value (control characters shown as visible symbols), its pieces (the ones the value filter uses are marked), the old value when it changed, and **Copy ref**, **Copy value**, **Copy as zw**, **Watch node** (adds a watch on that node and everything below it), **Value as JSON** (when the value is JSON) and **Node as JSON** (the node and everything below it in the Global viewer). Esc closes it.
* **Find** (Ctrl+F): searches the references and values of the open watches, with **▲ / ▼** (Enter / Shift+Enter, F3) and *n/m*; the match is opened and selected.
* **Copy zw** on a watch copies all its nodes as `zw` lines.
* **Limits** (as in WB): 1,000 nodes per watch at first, **More** doubles it up to 50,000; a value longer than 20,000 characters is cut and tagged **CUT** *length*; a read stops after about 800,000 characters, 200,000 subscripts scanned or 500,000 values checked, and says which. Removed nodes are only marked when both reads were complete, and a node past the end of a read that stopped early is not called new.
* Values can be split on `*`, `^`, `|`, `~` or your own delimiter.
* Each connection is an IRIS process (it can use a license seat like a terminal does). **IRIS: Global Watch - Show Last Query** prints the ObjectScript that was typed, if you need to see what runs on the server.


### 🔎 Data Inspector - Global Watch (the WB screen)
**IRIS: Open Data Inspector - Global Watch** (or **^ Global Watch** on the left of the status bar; setting `iris-terminal.globalWatch.statusBar` hides it) opens the WB screen *WBGlobalWatch* as an editor tab (it follows your color theme). It asks for the server, then the encoding (UTF-8 / Windows-1255, the last choice first), and opens with its own hidden session. One tab per server; opening it again brings that tab to the front. It is separate from the Global Watch panel and saves nothing: every new tab starts fresh, like the WB screen.

* **Tabs across the top**, each one a global of its own: namespace, the global (the `^` may be left out: `mtemp(,400)`), **Show** (Enter), **More** (twice as many, up to 50,000), **⟳ Refresh**, **?** (the syntax). **+** opens a new tab; ✕ closes one (the last one is cleared).
* The same pattern and **value filter** as Global Watch and WB: `^LRTAB(69,300:400)=$P1="B"`, `^mtemp(,400)=["abc"`, `=$P3<$P4`, `=($P3<$P4)&&($P5=2)`... `$P` uses the delimiter chosen in **Pieces**.
* A **tree** (opens down to the pattern's level; all of it when there are 200 nodes or fewer; ▶ / double-click; **⊞ ⊟**) or **Lines** (zw); a node's pieces under it. **Find** (Ctrl+F, ▲ ▼, n/m), **8-bit Hebrew**, **Highlight changes** (after Refresh: new / changed with the old value / removed - removed only when both reads were complete), **Copy** (all as zw).
* Click a row: its full reference and value at the bottom, its pieces (the ones the filter uses are marked), **Copy ref**, **Open ref** (that node in a new tab - change its pattern there), **Copy value**, **Copy as zw**, **{ } JSON** / **{ } Node as JSON** (the node in the **Global viewer**, as Global Watch's Node as JSON opens it - read again from the server). **{ } JSON** in the toolbar opens the whole result, as read, in the **Data Inspector**.
* Limits as in WB: 1,000 nodes (More doubles), values cut at 20,000 characters (**CUT** *length*), about 800,000 characters, 200,000 subscripts scanned, 500,000 values checked - the line under the toolbar says when a read stopped and why. Read only: nothing is set or killed.

### { } Global viewer (Show as JSON, from the editor)
A global, or one node of it and everything below, read from the server and shown in its own tab: the global as a tree, the JSON inside values opened up, the selected node beside it.

* **Open it:** rest the mouse on a global's name or a subscript in ObjectScript code and click **Show … as JSON** in the hover, or right-click > **IRIS: Show Global as JSON** with the cursor on it. On `set ^mtempTest(var)`: the name opens all of `^mtempTest`; `var` asks for the value of `var` (`123` is a number, `ABC` or `"ABC"` text) and opens `^mtempTest(<that value>)` and below. While a debug session is paused, the box already holds `var`'s current value.
* **The tree:** a row per subscript, in the global's order, with its value. A node's own value when it also has nodes below shows at the top (`value of ^mtempTest : 83`). A value that is **JSON** (`{"data":{...}}`) gets a JSON tag: its arrow opens the JSON in the tree (`data`, then its keys), strings, numbers and true/false each in their color.
* **Open alone / Open JSON:** on any node with something below it (hover the row), and in the side panel: that node, or the JSON in it (`^mtempTest(5)`, `^mtempTest(5) › data`), in its own tab. It shows at once from what was read; its Refresh reads that node again.
* **The header:** the global's name and each subscript (and inside JSON, each key) are clickable: they go to that level in the same tab (reading it from the server when it is a level above). Under it: namespace, server, how many nodes, when it was read.
* **Refresh** reads it again and keeps what you had opened. **Open as JSON** opens what is shown as a JSON document (JSON values written in as JSON). **Tree / JSON** switches the tab to the JSON text. **Filter** finds keys and values, inside JSON too (`PARTIAL` finds every node whose `graceType` is `PARTIAL`). Expand all / Collapse all.
* **The side panel:** the selected node's path (**Copy path**), its value split on `*` into numbered pieces, or its JSON formatted, and **Open … in its own tab**.
* **Read over Global Watch's hidden connection** for the editor's server (`isfs://server:NS/…` or `objectscript.conn`; opened if needed, with an open terminal's password and encoding when there is one), so nothing is typed into a terminal. `^["ACC"]g` reads from ACC. It follows your VS Code color theme.
* **Limits:** at most 5000 nodes (`iris-terminal.globalJson.maxNodes`; a bigger global shows its first nodes and says so) and 4000 characters per value (`iris-terminal.globalJson.maxValueLength`; a longer value ends with `…` and its JSON is not opened up). The hover link can be turned off with `iris-terminal.globalJson.hover`.

### 🔒 Manage Locks

**IRIS: Manage Locks** (Command Palette) shows a server's lock table in an editor tab, like the Management Portal's
Locks page, without leaving VS Code. Pick the server (the active terminal's or editor's server is offered first); a
hidden session logs in to it the way Global Watch does, and the tab opens.

- **The grid:** Owner (process), OS user, Mode, Reference, Routine (where the owner process is), Database, System. Click a column title to sort.
  A process **waiting** for a lock is marked yellow ("waiting for 11132"); the process **holding** that lock is
  marked red ("blocking 1").
- **Remove** / **Remove all for process** on each row (also on right-click, with Copy reference / Copy PID).
  The first click arms the button ("Click again to remove") for 3 seconds; the second one removes. The list is read
  again and a short message says what happened ("✓ Lock ^RIHAZ (process 3484) removed", or the server's error).
  Locks the server marks as not removable have no Remove.
- **Search** across all columns, or only the ones ticked in **Search in**.
- **Refresh** reads the lock table again. **Auto-refresh** (off by default) re-reads it every N seconds (10 by
  default; remembered per server). Pressing Refresh while it is on starts the count again.
- **Session pane** (bottom, read only): what the hidden session ran and what came back; **Show raw terminal text**
  shows the session's exact text.
- **Close session** ends the hidden session and closes the tab; closing the tab does the same.
- **Switch user...** (next to "connected as"): the server's own user, a user you signed in with there before, or
  **Sign in as another user...**. The page reconnects as that user; the choice is remembered for the server, a typed
  password only until VS Code closes. A rejected password is asked for again right away.
- **Remove** removes that one lock (the row); **Remove all for process** removes every lock the process holds (all its
  rows) - the Portal's "Remove" and "Remove all locks for process". The process is not told and keeps running.

The locks are read in `%SYS` with the same query the Portal uses (`%SYS.LockQuery:WebList`, or `:List` on servers
without it) and removed with `SYS.Lock.DeleteOneLock` / `DeleteAllLocks`, as your login - it needs the same rights
as removing locks in the Portal. The session switches to `%SYS` for each request and back.

### ⌨️ Send to Terminal
Select code in any editor, right-click, and choose **IRIS: Send to Terminal**. It types the code at the IRIS prompt and presses Enter. The *Fill in variables* step below is where you review it, so there is no separate "send but don't run" action any more. (The old command id `iris-terminal.sendSelection` still works for existing keybindings and does the same.)

With no selection, the current line is sent. Multi-line code is flattened to a single line (comments removed). Code that needs nothing filled in runs straight away.

**Which terminal.** With one IRIS terminal open it is used; with several, you are asked which one first.

**Fill in the variables.** Copied code usually depends on variables that only exist inside the original method. After the terminal is chosen (it is only asked when more than one is open), the code goes into the *Fill-in* tab in the bottom panel next to Terminal, so it never splits or covers your editor. It shows the code with every name that the code *reads* but does not assign as an inline field:

* **Tab / Enter** – next variable, **Shift+Tab** – back.
* **Enter on the last one** – sends the line and runs it. **Esc** – cancel.
* Leave a field empty to keep the original text. A variable used several times is typed once and mirrored where it repeats.
* A line under the code tells what you typed (number, string, object, by-reference...) and warns about unbalanced quotes or brackets.

Code without any such variable is sent straight away, without opening the tab.

Whatever you type is inserted as ObjectScript:

| You type | It becomes |
|---|---|
| `123125` | a number |
| `"B"` | the string B |
| `[1,2,3]` | a dynamic array |
| `{"ID":1}` | a dynamic object |
| `B` | the variable B |
| `.B` | variable B passed by reference |
| *(empty)* | the original text stays as it is |

```objectscript
set status=$zaccessor.Customer.tableSearch(search,.outSearch)
```
`search` → `{"ID":1}`, `.outSearch` → *(empty)* gives `set status=$zaccessor.Customer.tableSearch({"ID":1},.outSearch)`.

* A chain with method calls, like `outSearch.data.%Get(0).ID`, is one field as a whole when the calls only have literal arguments, so you can type the final value (`55`). To use an object instead, type it together with the call (`[{"ID":5}].%Get(0).ID`). If a call's arguments contain variables (`obj.Method(arg)`), only the object part is asked, and the arguments are asked on their own.
* **`..Method(`, `..Property`, `$this`** (code selected from a class): the class name is read from the file. `..ClassMethod(` becomes `##class(Pkg.Class).ClassMethod(` automatically. Instance methods, properties and `$this` need an object, so an **Object** row appears above the code: pick *Variable* and type the variable that holds the object (`obj` → `obj.Method(`), or *%New* (`##class(Pkg.Class).%New()`), or *%OpenId* (`##class(Pkg.Class).%OpenId(<id>)`, type the id). When the object is used several times it is created or opened once, up front, so every use shares it.
* A by-reference argument such as `.outSearch` is treated as filled in by the call, so later uses (`outSearch.data`) are not asked. If you type `.B` for it, those later uses are renamed to `B` too.
* Command abbreviations (`s`, `k`, `d`, `f`, …) are understood. Assignment targets (`set x=`, `for i=`, `new`, `kill`, `catch ex`) are not asked for.
* A compound answer such as `3+1` is wrapped in parentheses, because ObjectScript evaluates strictly left to right.
* `$$$OK`, `$$$ISOK(x)` and `$$$ISERR(x)` are translated automatically. Any other macro is asked for (macros do not exist at the terminal prompt); simple `#define Name value` macros found in your workspace's `.inc` files are offered as the default.
* `$this`, `..Property` and `..Method()` are asked for too, since they only work inside a class.

Setting: `iris-terminal.sendSelection.lookupMacros`.

**Kills on globals.** When the code (or, for *Run in Terminal*, the body of the label / method it calls) has a `kill` or `zkill` on a global, it is never run straight away: the *Fill in variables* tab opens even when there is nothing to fill in. The kill target is marked with a light dotted underline in the code, and a line next to *Run* / *Cancel* says what will be killed, as written: `Running will kill ^mtempTest(id,i)`, or `the whole global ^tmp` when there are no subscripts. A subscript you fill in shows its value (`^mtempTest(55,i)`); loop variables and expressions stay as they are, since they are only known when it runs. `kill @x` is listed as an indirect reference; process-private `^||x` globals are not listed. Only kills written in that code are seen, not ones inside other methods it calls.

**Old-style code.** Everything is sent as one line, so code that only works line by line is rewritten first so it means the same: a `FOR` or `IF` without braces covers just the rest of its line, and dot blocks (`D` at the end of a line, then lines starting with `.`) become braces. Code that already uses braces, and single lines, are sent as they are.

```objectscript
f i=1:1:3 D           ->   f i=1:1:3 {  s x=i  if x>2 {  w x,! } }
.s x=i
.if x>2 D
..w x,!
```

A `QUIT` in a dot block leaves just that block. Under a `FOR` that means "next iteration", so it becomes `CONTINUE`:

```objectscript
f i=1:1:5 d           ->   f i=1:1:5 {  set x=i+1  if x>10 { continue }  if x>3 {  w x,! } }
.set x=i+1
.if x>10 quit
.if x>3 d
..w x,!
```

Where there is no loop to continue (a dot block under an `IF`, or one with loops of its own), the block becomes
`do { ... } while 0` - a loop that runs once - so its `QUIT` still leaves only the block. What cannot be rewritten safely is pointed out in the *Fill in variables* tab before anything runs: an `ELSE` without braces or `$TEST` (they depend on an earlier `IF`), and a label at the start of a line.

**The Fill-in tab is always there.** Empty, it is a box to **paste or type code** into: **Run** (or Ctrl+Enter) sends it, and when it has variables it shows the fields first, as above (empty = keep as is). The header says where it runs (*runs in Dev - ACC*); code put in the tab itself goes to the terminal it last ran in, or the only one, or the one you pick, and **change terminal** picks another. When no IRIS terminal is open (or the one it ran in was closed), Run asks for the server (a terminal opens) and then the namespace, with the one it ran in before preselected. After a run the code stays, with *✓ Ran in ... at ...*, so you can change a value and run it again; **Clear** empties the box. Clicking the *IRIS Fill-in* tab yourself shows the empty box (what ran is in History; a snippet being edited, and text typed but not run, stay). **Esc** goes back to the editor and keeps what is in the tab. With Ctrl+Alt+R the cursor is in the first field, ready to type. Ctrl+Alt+R works as before: code with nothing to fill in still runs straight away; code that needs filling in is put in the tab.

**Favorites | History | Snippets** (on the right of the Fill-in tab; under it when the panel is narrow).
* **History** keeps code **run from the Fill-in tab**: filled in and run, or pasted / typed there and run. Code that Ctrl+Alt+R sends straight to the terminal is not kept, and neither is code that was cleared without running. One entry per code (as written, with its variables): running it again moves it up, counts it, and keeps the values it ran with last. Each row shows when, in which namespace and how many times. Up to 10 are kept (the oldest go first; favorites are not counted); **Clear history** deletes them (it asks first; favorites stay). The same on every workspace on this machine.
* **Rest the mouse** on a row: all of its code, the values it ran with, when and where.
* **Click** a row: it goes into the box with the values it ran with last (nothing runs). **▶** runs it again now with those values; a History entry from another namespace switches there first (`zn`). **☆** makes it a favorite, **+** saves it as a snippet, **×** deletes it.
* **Favorites** are the starred History entries: kept when the history is cleared, never dropped for space.
* **Snippets** lists your snippets (the Snippets tab still renames, edits and deletes them). Click puts one in the box; ▶ runs it (it asks which namespace, and fills in first when it has variables).

**Edit the code.** **✎ Edit** turns the code into a text box, with what you have filled in so far already in it. Enter adds a line (it is all flattened to one line when sent), **Run** or **Ctrl+Enter** runs it, **Esc** drops the edits and goes back to the fields. **✎ Done** goes back to the fields for the edited code; Run does the same when your edit added a variable that needs a value, so nothing is sent half filled in. **Ctrl+Enter** runs from the fields too.

**Snippets.** **Save as snippet** (in the Fill-in tab) keeps the code with its variables as written (no values) under a name; the **+** in the Snippets tab saves the editor's selection directly. Snippets are not tied to a terminal or a namespace and are the same in every workspace. The **Snippets** tab in the bottom panel lists them: each row shows what it needs (`fill in: customerId · .outSearch`, or `runs as is`), and a ⚠ icon with `kills ^g(id)` when it kills a global. The arrow shows the first 5 lines of its code (a longer one ends with *… N more lines - open the code*); hovering shows all of it in color with **Run · Edit code · Rename** links. Indentation is drawn narrow there: each level (a tab, or 4 leading spaces) is shown 1 space wide by default, display only (the saved code is not changed). The **Tab Width** menu (right-click a snippet, or the dropdown in the tab's title bar) switches between 1, 2, 3 and 4 spaces (setting `iris-terminal.snippets.tabSize`). **Double-click** a row (two clicks within half a second) or press **Enter** to run it; the row icons run, edit, rename and delete; **F2** renames, **Del** deletes, typing filters. **Edit code** opens the code in the Fill-in tab's edit mode: **Save** (Ctrl+S) updates the snippet, **Save and run** saves and runs it, Esc cancels. **IRIS: Run Snippet...** lists them too. Running one: the terminal is chosen the usual way (the only one, asked when there are several, opened when there is none), then a list asks **which namespace** to run in, with the terminal's current one first (Enter = run there, no `zn`); picking another adds `zn "NS"` in front. The server's namespace list is read once per VS Code session over a short hidden connection (like Global Watch), so the first time it fills in after a second or two; a namespace name can also be typed. Then the *Fill in variables* tab asks for the snippet's variables.

### 🐞 Debug (link above labels, functions and class methods)

A debugger of this extension's own, shown in VS Code's normal debug screen: the toolbar (Continue, Step Over / Into / Out, Restart, Stop), **Variables**, **Watch**, **Call Stack**, **Breakpoints** and the **Debug Console**. It works for classes (`.cls`) and routines (`.mac`, `.int`), talks to the server's own debugger over its web port (the same one the InterSystems extension uses) and adds what that one does not have:

* **Give a value to a variable that has none.** Add the variable to **Watch**: it shows `<UNDEFINED>`. Right-click it > **Set Value**, type `4.5`, `"text"` or any expression such as `amount*2`, and continue. Set Value in **Variables** works too, also on one subscript of an array (`arr(1,"x")`).
* **The Debug Console takes commands, like Studio's output window.** While the program is paused:
  * `set A="123"` (also `set A=1,B=A_"x"`) sets variables of the paused program, new ones too.
  * `w A` / `write "x=",A,!` prints values. A bare expression (`A`, `amount*rate/100`, `$zversion`) is evaluated as before.
  * `zw A,B` runs the real `zwrite` on the server, so it prints exactly what Caché / IRIS prints (all of `grid(...)` for `zw grid`, nothing for something undefined). Only a class method's private variable, which a command run from the debugger cannot see, is read node by node instead, with the same lines. `zw` alone prints every variable of the current level.
  * An error reads like Studio's: `w grid - Error <UNDEFINED>`.
  * Other commands (`kill A`, `do ##class(X.Y).Z()`, `set ^g(1)=5`, `merge`, `lock` ...) are run through `$XECUTE`. They reach globals and public variables - in code without procedure blocks that is every variable - but not the private variables of a method; when a `kill` leaves a variable alive for that reason, the console says so.
  * `halt`, `goto`, `quit`, `break`, `zn` are refused: they would end or derail the program being debugged.
  * Everything the program itself writes (`write` commands) shows in the Debug Console as it runs.
* **The IRIS Debug terminal: an output window like Studio's.** A terminal tab named **IRIS Debug** opens with the debug session (and is reused by the next one). Everything the program writes shows there as it runs; when it pauses, the place and the reason are shown (`■ stopped on an error at zMonthly+3^Loan.Calc.1`) and a prompt `USER (paused)>` takes the same commands as the Debug Console (`set`, `w`, `zw`, others through `$XECUTE`), with Up / Down for earlier commands and Ctrl+C to drop a line. While the program runs it only shows output. Closing the tab does not stop debugging; *IRIS: Show Debug Output* opens it again. Setting `iris-terminal.debug.outputTerminal` (on by default).
* **A stop on `<UNDEFINED>` asks for the value in a red box of its own.** When the program stops on an undefined variable, the line is marked red, the variable underlined, and the **IRIS Debug** tab of the bottom panel comes to the front with the box: the stopped line, the error, *The variable **JOBSHOWFF** has no value on this line*, `JOBSHOWFF =` with a one-line field (ready to type in), **Set and run line again** (Enter), **Add to Watch** and **Stop**. A value the server refuses is shown in the box, which stays. Esc closes it and leaves the program paused. The tab is only there while a value is wanted. (The box cannot be drawn between the lines of the code itself: the regular VS Code does not let an extension put a box of its own in the editor - only VS Code Insiders does.)
  * Other ways, with `iris-terminal.debug.onUndefined`: `editorField` (VS Code's red box under the line, and a small field right on the variable - VS Code's own inline field, the one F2 uses), `inputBox` (VS Code's red box, and a field at the top of the window).
  * A field *inside* the red box under the line is not possible in the regular VS Code: extensions cannot add anything to VS Code's error box, and drawing a box of their own in the editor is a *proposed* API that only VS Code Insiders allows. In Insiders, with `"enable-proposed-api": ["alonpe.iris-terminal-bridge"]` in `argv.json` and `iris-terminal.debug.onUndefined` set to `inline`, the designed compact box is used; in the regular VS Code `inline` gives a comment box under the line (VS Code draws its frame and a multi-line field).
  * `iris-terminal.debug.onUndefined`: `panel` (the default, above), `editorField`, `inputBox`, `inline` (a box under the line: a comment box in the regular VS Code, the designed box in VS Code Insiders) or `off` (not asked).
  * If the server ends the program on the error instead of pausing, a message says which variable it was and how to set it at a breakpoint before that line.

**Starting it.** Click **Debug** above a label or a `ClassMethod` (next to *Run in Terminal* and *Copy Invocation*); the arguments are asked in a box, written as in a call (`25000,36`), and remembered per method. Instance methods get no Debug link: debug a ClassMethod that calls them and put a breakpoint inside. `F5` in an ObjectScript file with no `launch.json` asks which label / ClassMethod of the file to debug (when VS Code first asks which debugger, pick *IRIS Debug (Terminal Bridge)*). In a `launch.json`:

```json
{ "type": "iris-terminal", "request": "launch", "name": "Monthly", "program": "##class(Loan.Calc).Monthly(25000,36)" }
```

(`"server"` and `"namespace"` can be added; left out, they are those of the file in the editor. `"request": "attach"` with `"processId"` debugs a process that is already running.)

**Two Debug links.** While the InterSystems extension shows its own *Debug* link, this one is named **Debug (Terminal Bridge)** and a one-time message offers to hide theirs. Hiding it (the setting `objectscript.debug.debugThisMethod`) leaves a single **Debug** link, which starts this debugger. *Copy Invocation* stays. The setting `iris-terminal.debug.lens.enabled` removes this extension's link instead.

**Where it connects.** To the web server of the file's server (`intersystems.servers` > *server* > `webServer`; for a local folder without that, the connection of the InterSystems extension), in the file's namespace, as that server's user. The password is the one the terminal uses, looked for in this order: `settings.json`, one typed for the debugger earlier in this VS Code session, an open IRIS terminal of that server, the one the terminal saved (Secret Storage), the InterSystems Server Manager (only when it gives it without asking). Only when none of these has one is it asked for - once - and you are asked whether to remember it; the terminal then uses it too. A saved password that the server rejects (one that changed) is asked for again and the saved one replaced. *IRIS: Show Debug Log* says where the password came from.

**When something does not work.** *IRIS: Show Debug Log* opens the **IRIS Debug** log (Output panel): the sign-in, every command sent to the server's debugger and every answer (`>>` / `<<`). It can hold values of your variables and stays on this computer; `iris-terminal.debug.trace` turns the command lines off.

**Limits.** The server runs the last compiled version: save and compile before debugging, or lines will not match. A breakpoint in a class has to be on a line inside a method. Stepping by single command (`iris-terminal.debug.stepGranularity`) needs IRIS 2023.1.5 / 2024.1.1 or later; older servers step by line.

---

## 🚀 How to Use

1.  **Open Terminal**: Click the terminal icon in the Explorer title bar or right-click any folder and select **"IRIS: Open Terminal"**.
2.  **Select Server**: Choose from your configured InterSystems servers.
3.  **Choose Encoding**: Select between UTF-8 (Modern IRIS) or Windows-1255 (Legacy/Hebrew Caché).
4.  **Inspect Globals**: When a global reference appears in the terminal output (e.g., `^User.Data(1)="A*B*C"`), `Ctrl+Click` it to launch the **Data Inspector** in a side pane.

---

## ⚙️ Configuration

The extension leverages your existing InterSystems server definitions. Ensure your `settings.json` includes the standard server format:

```json
"intersystems.servers": {
    "LocalServer": {
        "host": "127.0.0.1",
        "username": "_SYSTEM",
        "password": "SYS",
        "description": "Production Server"
    }
}
```

### ▶ Run in Terminal (link above labels, functions and methods)
A **Run in Terminal** link appears next to *Debug | Copy Invocation* above every label in `.mac` / `.int` files and every `Method` / `ClassMethod` in `.cls` files. Click it and the call is built, run through the same *Fill in variables* step, and sent to the IRIS terminal:

| Signature | What is sent |
|---|---|
| routine function `TestFunction(test)` (its body has a `quit value` / `return value`) | `set status=$$TestFunction^WBLRSHOWFF(test)` |
| routine label `TestLabel(test)` (only a bare `quit`, or none) | `do TestLabel^WBLRSHOWFF(test)` |
| `ClassMethod getAllTables(ByRef out) As %Status` in `Tafnit.App.Portfolio.utils` | `set status=##class(Tafnit.App.Portfolio.utils).getAllTables(.out)` |
| `ClassMethod Reset()` (no return type) | `do ##class(Tafnit.App.Portfolio.utils).Reset()` |
| instance `Method Save(id) As %Status` | you choose the object (a variable you have, `%New()` or `%OpenId(id)`), e.g. `set status=##class(...).%OpenId(12).Save(5)` |

* The routine name comes from the `ROUTINE` line (or the file name); the class name from the `Class` line. `ByRef` / `Output` / `InOut` parameters of a method, and `&name` / `*name` in the signature of a routine label, are passed as `.name`.
* A label counts as a function when its body (down to the next label) has a `quit` or `return` that carries a value. When unsure it uses `do`, which is harmless for a function and avoids an error for a subroutine.
* The result lands in a variable called `status`; look at it in the terminal (`zw status`).
* **Which terminal, which namespace.** The editor's server and namespace come from its address (`isfs://server:NS/...`) or the workspace's `objectscript.conn`. A terminal of that server that is already on that namespace is used (the active one first). If the only terminals of that server are on another namespace, one of them is switched with `zn "NS"` typed in the same line before the code (a namespace that does not exist stops the line, so nothing runs in the wrong place), and it stays on that namespace. If there is no terminal for that server, one is opened on the editor's namespace (it asks for the encoding the first time and remembers it) and the code is sent once it is at a prompt. If a server's only terminal is disconnected, you are told to reconnect it. When the editor's server cannot be told (a plain local file without `objectscript.conn`), it uses the open terminal as before (asked when there are several) or starts the normal *open terminal* flow when there is none. The same applies to **Send to Terminal**.
* The link needs the extension to be loaded when an ObjectScript file opens (a small one-time load per VS Code window). Switch the link off with the setting `iris-terminal.runLens.enabled`.
