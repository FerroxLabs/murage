# The shared parts of the one look

Import each from its own file: `import { Button } from "@/components/ui/Button"`. Each brings its own styles, so it loads with your screen. Words come from you, through `t()`. Build with the parts and the tokens; write no new sizes or colours.

**Tokens** (`src/styles.css`): type `font: var(--lk-t-badge | meta | body | strong | lead | title | page)`, space `--lk-1` to `--lk-7` (4 8 12 16 24 32 48), corners `--lk-r-control | row | card | pill`, icons `--lk-i-s | m | l | xl`, card edge `--lk-line`.
**Tones**: `"ok" | "warn" | "bad" | "accent"`, none is grey. **Icons**: pass the lucide component itself, `icon={RefreshCw}`.

| Part (file) | Props (`?` = may be left out) | Use |
|---|---|---|
| `Button` | `kind?` primary, secondary (default), quiet, danger; `icon?` `after?` `action?`; all button props | One primary a view. Danger only in a confirm dialog. |
| `IconButton` (Button) | `icon` `name` `kind?` (quiet) `action?`; button props | `name` is spoken and is the tooltip. |
| `useButtonAction` (Button) | `(work, { working, done, failed? })` | Work that takes time. `work` throws when it failed. |
| `ActionLine` (Button) | `action` | Always draw one for each action: it shows the failure and speaks the rest. |
| `Badge` | `tone?` `icon?` children | A status word. |
| `Count` (Badge) | `value` `loud?` | `loud` only for what waits on the person. |
| `Dot` (Badge) | `tone?` | Beside a word, never alone. |
| `Chip` | `dot?` tone or "plain", `on?` `count?`; button props | `on` true or false makes it a filter. |
| `Chips` (Chip) | `label` children | The strip of chips. |
| `Card` | `title?` `count?` `loud?` `aside?` `pad?` `className?` children | `aside` is one button. `pad` for children that are not Rows or a QuietLine. |
| `CardSubhead` (Card) | children | "Decide", "Yesterday". |
| `Rows` (Row) | `label?` `tiles?` children | The list round every Row. `tiles`: each row is its own small card. |
| `Row` | `title` `meta?` `lead?` `trail?` `actions?` `onOpen?` `expanded?` `wrap?` children? | See below. |
| `Lead` (Row) | `icon` `tone?` | For `lead`. A bot uses `BotAvatar` at 28. |
| `Notice` | `tone?` ok, warn, bad; `icon?` `title` `text?` `action?` children? | One sentence, one more line. Group related actions together so both remain available on a phone. |
| `QuietLine` (Notice) | `icon` `action?` children | What an empty block shrinks to. |
| `Answer` | `tone?` `icon` `title` `text?` `actions?` children? | First on a status page. |
| `EmptyState` | `icon` `title` `text?` `actions?` | Only when the whole page is empty. |
| `Tabs` | `label` `options` [{ value, label, count?, id?, panelId? }] `value` `onPick` | Pages within a screen. Link tabs to panels with id and panelId. |
| `Sheet` | `title` `lead?` `badge?` `actions?` `onClose` `width?` `docked?` `managedFocus?` children | Put inside a positioned page. Opens on the right at 420, or 320 docked. Set managedFocus when the containing layer handles focus and Escape. |
| `ErrorCard` | `tone?` warn or bad, `icon` `title` `text` `action?` `second?` `details?` `detailsLabel?` `standalone?` children? | Pass only details safe to display and copy. Standalone centres the card on a page. |
| `TextArea`, `SearchMatch` (Field) | label and textarea props, or matched words as children | Multiline input and a search highlight. |
| `ThreadRow` (Row) | `status` `current?` and other Row props | Status replaces the lead. Include the state word in meta. |
| `Pill`, `ToolButton`, `Trough` (BarParts) | button props, ToolButton also takes `icon`. Trough takes group props. | Chat bar. Give icon buttons a name. Use Lucide icons directly. |
| `Field` | `label` `icon?`; input props | One line to type in. `label` is spoken. |
| `Select` (Field) | `label` `icon?`; select props, `<option>` children | A filter such as "All bots". |
| `Segmented` | `label` `options` [{ value, label }] `value` `onPick` | Calm or Detailed. |
| `Skeleton` | `shape` answer, rows, tiles; `label` `count?` | While loading. |
| `PageArea` | `head?` `narrow?` children | The page's room. `narrow`: one column, 1240 at most. |
| `PageHead` (PageArea) | `title` `id?` `before?` children? | Title left, buttons right. |
| `Columns` (PageArea) | `first?` `second` `third?` `across?` | Needs you, the day, the team. Pass `null` for an empty `first`. |
| `Tiles` (PageArea) | children | Cards side by side. |

**Row**: `onOpen` makes the whole row the button and draws the arrow, so do not add an Open button. Buttons go in `actions` (Approve, Deny), never in `trail` (a time, a Badge). `expanded` is for a row that opens in place; its content is the children.

```tsx
// `done` is said when `work` resolves, so `work` ends when the RESULT is known. A route that answers 202 has only started the work: read its status until the end.
const check = useButtonAction(() => api("/api/engine-health"), { working: t("…"), done: t("…") });

<main className={BOX_FRAME} aria-labelledby="health-title">
  <BoxHead><PageArea head><PageHead id="health-title" title={t("…")}><IconButton icon={X} name={t("…")} onClick={onLeave} /></PageHead></PageArea></BoxHead>
  <BoxBody>
    <PageArea>
      <Answer tone="warn" icon={Clock} title={t("…")} actions={<Button kind="primary" action={check}>{t("…")}</Button>}><ActionLine action={check} /></Answer>
      <Rows tiles><Row lead={<Lead icon={Cpu} />} title="Claude" meta={t("…")} trail={<Badge tone="ok" icon={Check}>{t("…")}</Badge>} /></Rows>
    </PageArea>
  </BoxBody>
</main>
```

**A lost answer is not a failure**: the line without `failed` says "That did not work. Try again." For an approval, a message or anything else that must not happen twice, that may be untrue: read the state again before you say how it ended, or give a `failed` line that says it is not known.

**Your spec**: `src/e2e/look-rules.ts` has the shared checks: `await checkLook(page, page.getByRole("main"))` at each of `LOOK_WIDTHS`.
**Not here**: progress bar, composer frame. Undo stays `UndoToast.tsx`. The quick panel's own page cannot load React: Y1 copies the sizes.

## The second set (1.0.28): settings, menus, dialogs, side lists

| Part (file) | Props (`?` = may be left out) | Use |
|---|---|---|
| `SettingsCard` | `title` `badge?` `action?` `help?` `info?` { name, text }; section props | One subject. `info` is the longer help behind (i). Inside: the rows below, `Rows`, a `Notice`. No card in a card. |
| `FormRow` | `readOnly?` `label` `help?` `error?` `save?` `inline?` `labelId?` `htmlFor?` children | For facts, use readOnly inside a dl with the value as children. Label left, control right; under 520 the control drops below. Children as a function get what to spread on the control: `{(says) => <Field label={…} {...says} />}`. `inline` for a tick or a switch. |
| `SwitchRow` (Switch) | `label` `help?` `checked` `onSave` `words?` `disabled?` children? | A setting that works at once. Children: controls before the switch. |
| `Switch` | `checked` `onChange` `busy?`; button props | In a `Row`'s `actions`. Give it `aria-label`. |
| `useSaved` (use-saved) | `(saved, save, words?)` gives `value` `change` `retry` `action` | The same for a `Select`, `Segmented` or `RadioRows`: `<FormRow save={font}>` says how it went. |
| `RadioRows` (RadioRow) | `label` `options` [{ value, title, meta?, lead?, trail?, off? }] `value` `onPick` | One of a few, each with its line. `off` cannot be chosen; say why in `meta`. |
| `Checkbox` | `label` `meta?` `lead?` `trail?` or `bare` `label`; `onChange(next)`; input props | A list to pick from, or an agreement. `bare` in a `FormRow`. |
| `Checkboxes` (Checkbox) | `label` children | The group round them. |
| `Select` (Field) | as above | In a `FormRow` it is the settings select. |
| `Menu` | `label` `trigger` `title?` `face?` `text?` `align?` start, end or right, `anchor?` children | `trigger={(props) => <Button {...props}>…</Button>}`. Also inside a `Dialog`. |
| `MenuRow` (Menu) | `icon?` `label` `detail?` `note?` `keys?` `tabIndex?` `aria-label?` `keepOpen?` `chosen?` `checked?` `off?` `danger?` `onSelect` or `submenu` of MenuRows | `keepOpen` allows an inline editor. `detail` makes two lines. `chosen`: one of several. `checked`: on or off. |
| `MenuLine` (Menu) | | Between two groups. |
| `Dialog` | `title` `text?` `actions?` `size?` 440, 560, 640 or 720, `wide?` `onClose` `layerLifecycle?` children | Draw it only while open. Escape and Close shut it before `onClose` runs, so `onClose` must always stop drawing it, also while something saves. `actions`: quiet Cancel, then the action; Close appears with an explicit size or without actions. Only the body scrolls. |
| `Tile` | `icon` `tone?` `title` `fact?` `trail?` `onOpen` | A fact that cannot be read is left out, never guessed. |
| `TileGrid` (Tile) | `label` children | The grid round them. |
| `BotFace` | `bot` `size?` 20, 28, 36, 48 `spoken?` | Silent, because the name is beside it. |
| `BotFaces` (BotFace) | `bots` `size?` `max?` | A team, a channel. |
| `SidebarRow` | `name` `lead` `mark?` `meta?` `selected?` `state?` { kind, word } `trail?` `actions?` `dense?` `editor?` `onOpen`; div props | `state` kinds: needs, working, unread. `dense` for the list in Settings. |

**A save that fails.** `SwitchRow` and `useSaved` show the new value at once and, when `save` throws, go back to the last value known to be kept (the last `saved` read, or the last save that worked); the row says so where its help was, with Try again.
- `save` resolves only when the change is known to be kept. A server that answers "started" has not kept it: wait for the result.
- An answer can get lost after the server acted. So read the setting again after every save, also one that worked, and pass it as `saved` (the hook cannot tell a second reading of the same value from no reading): when it holds the wanted value, the failure line goes away by itself. Say "Nothing changed" in `words.failed` only where you did that.
- Pass text, numbers or true and false, not objects.

**Long words.** Labels, help and buttons in these parts wrap. In a side row the name and the state word end in an ellipsis; both are spoken in full. Width of a `Field` in a `FormRow` is 280; `className="lk-short"` is for a time or a number.

**Your spec**: `LOOK_EDGES` in `look-rules.ts` adds 320, 360 and both sides of each step of the page; `noCutWords(root)` finds a word a button, card or menu cuts. Try one with German words.
