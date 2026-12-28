// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ?page=more of look-kit-fixture.tsx: the second set of shared parts (menu, dialog, settings card, tick rows, tiles, faces,
// side rows) as the 1.0.28 screens use them. ?lang=de shows long German words. `settle(error?)` ends the save that runs.
import { useState } from "react";
import { Archive, BellOff, Bug, Cpu, Crown, Ellipsis, Globe, Hand, List, MessageSquare, Pencil, Search, Settings, ShieldCheck, ShieldOff, Smartphone, Sun, Trash2, User, Zap } from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { BotFace, BotFaces, type FaceSize } from "@/components/ui/BotFace";
import { BOX_FRAME, BoxBody, BoxHead } from "@/components/ui/BoxShell";
import { Button, IconButton } from "@/components/ui/Button";
import { Checkbox, Checkboxes } from "@/components/ui/Checkbox";
import { Dialog } from "@/components/ui/Dialog";
import { Field, Select } from "@/components/ui/Field";
import { FormRow } from "@/components/ui/FormRow";
import { Menu, MenuLine, MenuRow } from "@/components/ui/Menu";
import { Notice } from "@/components/ui/Notice";
import { PageArea, PageHead } from "@/components/ui/PageArea";
import { RadioRows } from "@/components/ui/RadioRow";
import { Lead, Row, Rows } from "@/components/ui/Row";
import { Segmented } from "@/components/ui/Segmented";
import { SettingsCard } from "@/components/ui/SettingsCard";
import { SidebarRow } from "@/components/ui/SidebarRow";
import { SwitchRow } from "@/components/ui/Switch";
import { Tile, TileGrid } from "@/components/ui/Tile";
import { useSaved } from "@/components/ui/use-saved";

const EN = {
  page: "General", needs: "Needs you", working: "Working", unread: "Unread", attention: "Needs your attention", attentionHelp: "A bot waits for your answer.", failed: "That did not work. The switch is back where it was.",
  previews: "Show notification previews", quiet: "Quiet hours", quietHelp: "No sound or banner between these times.", look: "Appearance", light: "Light", dark: "Dark", auto: "Automatic", font: "Interface font", email: "Your email",
  badEmail: "That email address does not look right.", about: "About me", write: "Write", allow: "Request notification permission", noNotify: "Your computer does not let Murage notify you yet.", notifications: "Notifications", aboutNotifications: "About notifications",
  long: "Banners come from your computer. Murage asks once, and you can change it in the system's own settings.", you: "You", approvals: "Approvals", start: "New conversations start at this level.", setup: "Your setup", models: "Models & engines", modelsFact: "2 engines ready, Flux key connected", ready: "Ready",
  backups: "Backups", backupsFact: "On, last backup today 03:00, 2.4 GB", phone: "Phone and other devices", rules: "How every bot behaves", rulesFact: "5 bots, 4 ask first", jobs: "What can I take off your plate?", brief: "Brief me every morning", briefMeta: "Calendar, email and news in one page, every morning at 8.", recommended: "Recommended",
  notes: "Make sense of these notes", notesMeta: "Paste or drop notes; get the decisions and the next steps.", idle: "Let Murage close and reopen itself when idle", compare: "Compare the levels", level: "Approvals for this chat", levelText: "This chat only. New chats with Sable start at Ask first.",
  ask: "Ask first", askMeta: "Asks before each action that needs your yes.", autoLevel: "Auto", autoMeta: "Asks before risky commands, new contacts, deleting, paying.", full: "Full access", fullMeta: "Asks only before new contacts, deleting, paying and keys.", none: "No limits", noneMeta: "Set this on your computer.",
  more: "More", rename: "Rename", inspector: "Inspector", del: "Delete", pick: "Choose a bot", pickText: "It gets the conversation and everything in it.", cancel: "Cancel", move: "Move it", explain: "What each level does", chief: "Chief of Staff", clear: "Clear", record: "Record a shortcut", shortcut: "Global shortcut",
};
const DE: typeof EN = {
  page: "Allgemeine Einstellungen", needs: "Braucht deine Entscheidung", working: "Arbeitet gerade", unread: "Ungelesen", attention: "Benachrichtigungseinstellungen für Freigabeanfragen", attentionHelp: "Ein Bot wartet auf deine Antwort und arbeitet ohne sie nicht weiter.", failed: "Das hat nicht geklappt. Der Schalter steht wieder so wie vorher.",
  previews: "Benachrichtigungsvorschau auf dem Sperrbildschirm anzeigen", quiet: "Ruhezeiten für Benachrichtigungen", quietHelp: "Zwischen diesen Uhrzeiten gibt es weder Ton noch Banner.", look: "Erscheinungsbild", light: "Helles Design", dark: "Dunkles Design", auto: "Systemeinstellung", font: "Schriftart der Benutzeroberfläche", email: "Deine E-Mail-Adresse",
  badEmail: "Diese E-Mail-Adresse sieht nicht richtig aus.", about: "Informationen über mich", write: "Beschreibung bearbeiten", allow: "Benachrichtigungsberechtigung anfordern", noNotify: "Dein Computer lässt noch keine Benachrichtigungen von Murage zu.", notifications: "Benachrichtigungseinstellungen", aboutNotifications: "Über Benachrichtigungen",
  long: "Banner kommen von deinem Computer. Murage fragt einmal, danach änderst du es in den Systemeinstellungen.", you: "Persönliche Angaben", approvals: "Freigabeeinstellungen", start: "Neue Unterhaltungen beginnen auf dieser Freigabestufe.", setup: "Deine Einrichtung", models: "Sprachmodelle und Ausführungsumgebungen", modelsFact: "2 Ausführungsumgebungen einsatzbereit, Schlüssel verbunden", ready: "Einsatzbereit",
  backups: "Datensicherungen", backupsFact: "Eingeschaltet, letzte Datensicherung heute 03:00, 2,4 GB", phone: "Smartphone und weitere Geräte", rules: "Verhaltensregeln für alle Bots", rulesFact: "5 Bots, 4 fragen immer zuerst", jobs: "Was kann ich dir abnehmen?", brief: "Morgendliche Zusammenfassung", briefMeta: "Kalender, E-Mails und Nachrichten auf einer Seite, jeden Morgen um 8.", recommended: "Empfehlenswert",
  notes: "Besprechungsnotizen zusammenfassen", notesMeta: "Notizen einfügen; du bekommst die Entscheidungen und die nächsten Schritte.", idle: "Murage darf sich bei Inaktivität schließen und wieder öffnen", compare: "Freigabestufen miteinander vergleichen", level: "Freigabestufe dieser Unterhaltung", levelText: "Gilt nur hier. Neue Unterhaltungen mit Sable beginnen mit „Zuerst fragen“.",
  ask: "Zuerst fragen", askMeta: "Fragt vor jeder Aktion, die deine Zustimmung braucht.", autoLevel: "Automatisch", autoMeta: "Fragt vor riskanten Befehlen, neuen Kontakten, Löschungen und Zahlungen.", full: "Uneingeschränkter Zugriff", fullMeta: "Fragt nur vor neuen Kontakten, Löschungen, Zahlungen und Schlüsseln.", none: "Keine Einschränkungen", noneMeta: "Das stellst du auf deinem Computer ein.",
  more: "Weitere Aktionen", rename: "Unterhaltung umbenennen", inspector: "Ausführungsprotokoll", del: "Unterhaltung unwiderruflich löschen", pick: "Bot für die Weiterbearbeitung auswählen", pickText: "Der Bot bekommt die Unterhaltung mit allen Inhalten.", cancel: "Abbrechen", move: "Unterhaltung an diesen Bot übergeben", explain: "Was die Freigabestufen bedeuten", chief: "Stabschef", clear: "Zurücksetzen", record: "Tastenkombination aufzeichnen", shortcut: "Systemweite Tastenkombination",
};
type Level = "ask" | "auto" | "full" | "none";
const bot = (name: string, color: "orange" | "green" | "pink" | "blue" | "purple") => ({ name, color });
const TEAM = [bot("Sable", "orange"), bot("Juno", "green"), bot("Moss", "pink"), bot("Orion", "blue"), bot("Wren", "purple")];
const [SABLE, JUNO, MOSS, ORION, WREN] = TEAM as [typeof TEAM[0], typeof TEAM[0], typeof TEAM[0], typeof TEAM[0], typeof TEAM[0]];

export function MorePage({ german, opened, hold }: { german: boolean; opened: string[]; hold: (settle: (error?: string) => void) => void }) {
  const w = german ? DE : EN;
  const say = (what: string) => () => { opened.push(what); };
  /** A save the spec ends itself. */
  const save = () => new Promise<void>((resolve, reject) => hold((error) => (error ? reject(new Error(error)) : resolve())));
  const [attention, setAttention] = useState(true);
  const [skin, setSkin] = useState<"light" | "dark" | "auto">("dark");
  const [level, setLevel] = useState<Level>("ask");
  const [jobs, setJobs] = useState({ brief: true, notes: false, idle: true });
  const [font, setFont] = useState("inter");
  const [dialog, setDialog] = useState<"pick" | "explain" | null>(null);
  const [heir, setHeir] = useState("Moss");
  const fontSave = useSaved(font, async (next) => { await save(); setFont(next); });
  const levels = [["ask", w.ask, w.askMeta, Hand], ["auto", w.autoLevel, w.autoMeta, ShieldCheck], ["full", w.full, w.fullMeta, ShieldOff], ["none", w.none, w.noneMeta, Zap]] as const;
  return (
    <main className={`${BOX_FRAME} h-full min-w-0 flex-1 bg-app`} aria-labelledby="more-title">
      <BoxHead>
        <PageArea head>
          <PageHead id="more-title" title={w.page}>
            <Menu label={w.level} title={w.level} text={w.levelText} trigger={(props) => <Button icon={Hand} {...props}>{levels.find(([id]) => id === level)![1]}</Button>}>
              {levels.map(([id, name, meta, icon]) => <MenuRow key={id} icon={icon} label={name} detail={meta} chosen={id === level} off={id === "none"} onSelect={() => setLevel(id)} />)}
              <MenuLine />
              <MenuRow icon={List} label={w.compare} onSelect={() => setDialog("explain")} />
            </Menu>
            <Menu align="end" label={w.more} trigger={(props) => <IconButton icon={Ellipsis} name={w.more} {...props} />}>
              <MenuRow icon={Pencil} label={w.rename} keys="F2" onSelect={say("rename")} />
              <MenuRow icon={Bug} label={w.inspector} checked onSelect={say("inspector")} />
              <MenuRow icon={User} label={w.pick} onSelect={() => setDialog("pick")} />
              <MenuLine />
              <MenuRow icon={Trash2} label={w.del} danger onSelect={say("delete")} />
            </Menu>
          </PageHead>
        </PageArea>
      </BoxHead>
      <BoxBody>
        <PageArea>
          <SettingsCard title={w.notifications} badge={<Badge tone="ok">{w.ready}</Badge>} info={{ name: w.aboutNotifications, text: w.long }}>
            <Notice tone="warn" icon={BellOff} title={w.noNotify} action={<Button onClick={say("allow")}>{w.allow}</Button>} />
            <SwitchRow label={w.attention} help={w.attentionHelp} checked={attention} onSave={async (next) => { await save(); setAttention(next); }} words={{ failed: w.failed }} />
            <SwitchRow label={w.previews} checked={false} onSave={save} />
            <SwitchRow label={w.quiet} help={w.quietHelp} checked onSave={save}><Field label="Start" defaultValue="22:00" className="lk-short" /><Field label="End" defaultValue="07:00" className="lk-short" /></SwitchRow>
          </SettingsCard>
          <SettingsCard title={w.you}>
            <FormRow label={w.email} error={w.badEmail}>{(says) => <Field label={w.email} defaultValue="alex@example" {...says} />}</FormRow>
            <FormRow label={w.look}><Segmented label={w.look} value={skin} onPick={setSkin} options={[{ value: "light", label: w.light }, { value: "dark", label: w.dark }, { value: "auto", label: w.auto }]} /></FormRow>
            <FormRow label={w.font} save={fontSave}>{(says) => <Select label={w.font} {...says} value={fontSave.value} onChange={(event) => fontSave.change(event.target.value)}><option value="inter">Inter</option><option value="system">{w.auto}</option></Select>}</FormRow>
            <FormRow label={w.shortcut}><Button>{w.record}</Button><Button kind="quiet">{w.clear}</Button></FormRow>
            <FormRow label={w.about}><Button icon={Pencil}>{w.write}</Button></FormRow>
            <FormRow label={w.idle} inline><Checkbox bare label={w.idle} checked={jobs.idle} onChange={(idle) => setJobs({ ...jobs, idle })} /></FormRow>
          </SettingsCard>
          <SettingsCard title={w.approvals} help={w.start} action={<Button icon={List} onClick={() => setDialog("explain")}>{w.compare}</Button>}>
            <RadioRows label={w.approvals} value={level} onPick={setLevel} options={levels.map(([value, title, meta]) => ({ value, title, meta, off: value === "none" }))} />
          </SettingsCard>
          <SettingsCard title={w.jobs}>
            <Checkboxes label={w.jobs}>
              <Checkbox label={w.brief} meta={w.briefMeta} trail={<Badge tone="accent">{w.recommended}</Badge>} checked={jobs.brief} onChange={(brief) => setJobs({ ...jobs, brief })} />
              <Checkbox label={w.notes} meta={w.notesMeta} checked={jobs.notes} onChange={(notes) => setJobs({ ...jobs, notes })} />
            </Checkboxes>
          </SettingsCard>
          <TileGrid label={w.setup}>
            <Tile icon={Globe} tone="ok" title={w.models} fact={w.modelsFact} trail={<Badge tone="ok">{w.ready}</Badge>} onOpen={say("models")} />
            <Tile icon={Archive} title={w.backups} fact={w.backupsFact} onOpen={say("backups")} />
            <Tile icon={Smartphone} title={w.phone} onOpen={say("phone")} />
            <Tile icon={Cpu} title={w.rules} fact={w.rulesFact} trail={<BotFaces bots={TEAM} />} onOpen={say("rules")} />
          </TileGrid>
          <SettingsCard title="Faces"><div style={{ display: "flex", alignItems: "end", gap: 16 }}>{([20, 28, 36, 48] as FaceSize[]).map((size) => <BotFace key={size} bot={SABLE} size={size} spoken />)}<BotFaces bots={TEAM} size={28} max={3} /></div></SettingsCard>
          <div data-side-list="" style={{ display: "grid", gap: 2, maxWidth: 264, padding: 8, background: "var(--color-panel)" }}>
            <SidebarRow name="Today" lead={<Sun className="lk-ico" />} onOpen={say("today")} />
            <SidebarRow name={w.needs} lead={<MessageSquare className="lk-ico" />} trail={<Badge tone="accent">4</Badge>} onOpen={say("needs")} />
            <SidebarRow name="Sable" selected meta="Good morning, Alex. Three things matter today." mark={<Crown className="lk-ico" role="img" aria-label={w.chief} />} lead={<BotFace bot={SABLE} size={36} />} trail="3 hr" onOpen={say("Sable")} actions={<IconButton icon={Ellipsis} name={`${w.more}: Sable`} onClick={say("more Sable")} />} />
            <SidebarRow name="Orion" meta="Deploying the launch site" state={{ kind: "needs", word: w.needs }} lead={<BotFace bot={ORION} size={36} />} onOpen={say("Orion")} />
            <SidebarRow name="Wren" meta="Here is a first draft." state={{ kind: "unread", word: w.unread }} lead={<BotFace bot={WREN} size={36} />} onOpen={say("Wren")} />
            <SidebarRow name="Juno" state={{ kind: "working", word: w.working }} lead={<BotFace bot={JUNO} />} onOpen={say("Juno")} />
            <SidebarRow name="Moss" lead={<BotFace bot={MOSS} />} onOpen={say("Moss")} />
            <SidebarRow dense selected name={w.page} lead={<Settings className="lk-ico" />} onOpen={say("general")} />
            <SidebarRow dense name="Moss" lead={<BotFace bot={MOSS} size={20} />} onOpen={say("Moss settings")} />
          </div>
        </PageArea>
      </BoxBody>
      {dialog === "pick" && (
        <Dialog title={w.pick} text={w.pickText} onClose={() => setDialog(null)} actions={<><Button kind="quiet" onClick={() => setDialog(null)}>{w.cancel}</Button><Button kind="primary" onClick={() => { opened.push(heir); setDialog(null); }}>{w.move}</Button></>}>
          <Field label={w.pick} icon={Search} placeholder={w.pick} />
          <RadioRows label={w.pick} value={heir} onPick={setHeir} options={[...TEAM, bot("Atlas", "green"), bot("Fern", "blue"), bot("Hale", "pink"), bot("Iris", "purple"), bot("Koa", "orange"), bot("Lumen", "green")].map((one) => ({ value: one.name, title: one.name, meta: w.askMeta, lead: <BotFace bot={one} /> }))} />
        </Dialog>
      )}
      {dialog === "explain" && (
        <Dialog wide title={w.explain} onClose={() => setDialog(null)}>
          <Rows label={w.explain}>{levels.map(([id, name, meta, icon]) => <Row key={id} wrap lead={<Lead icon={icon} />} title={name} meta={meta} trail={id === level ? <Badge tone="accent">{w.ready}</Badge> : undefined} />)}</Rows>
          <Menu label={w.more} title={w.chief} trigger={(props) => <Button {...props}>{w.more}</Button>}><MenuRow label={w.rename} onSelect={say("rename inside")} /><MenuRow label={w.inspector} onSelect={say("inspector inside")} /></Menu>
        </Dialog>
      )}
    </main>
  );
}
