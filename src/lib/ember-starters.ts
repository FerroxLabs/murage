// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Bell, Briefcase, Bug, Calculator, CalendarCheck, CalendarDays, ChartColumn, Check, CircleEllipsis, Clipboard, CodeXml, FileText, Folder, GraduationCap, Heart, House, Lightbulb, ListChecks, Mail, Megaphone, MessageCircle, MessagesSquare, Palette, PanelsTopLeft, PenLine, Phone, Pin, Presentation, QrCode, Receipt, Reply, Rocket, Scale, Search, ShoppingBag, Star, Store, Sun, Tag, AlignLeft, TrendingUp, Users, Utensils, Wrench } from "lucide-react";

export const kinds = [
  { id: "k1", icon: Sun, points: [
    { id: "k1p1", icon: ListChecks, repeat: "weekdays", ask: "The person pastes or dictates what is on their plate, in any order. Turn exactly that into a plan to tick: one thing to start with, the quick ones together, then the rest. Add nothing to it and invent no times." },
    { id: "k1p2", icon: CalendarDays, repeat: "weekdays", ask: "With the calendar connected: list today's fixed appointments in order with the gaps, the ones that overlap or sit back to back, and the longest open stretch. Use only what is really there; invent nothing." },
  ] },
  { id: "k2", icon: House, points: [
    { id: "k2p1", icon: Utensils, repeat: "weekly", ask: "Suggest five easy weeknight dinners from common ingredients, one line each, real dishes. Assume nothing about the household or diet; add one line on how to make them meatless." },
    { id: "k2p2", icon: ListChecks, repeat: null, ask: "Write a general household chores list grouped by how often, as a checklist. Assume nothing about the home or who lives there." },
    { id: "k2p3", icon: Wrench, repeat: null, ask: "Write a short, polite repair request that works for a landlord, a building manager or a tradesperson. Do not invent the defect, a date or a deadline: leave those as open lines to fill in." },
  ] },
  { id: "k3", icon: Store, points: [
    { id: "k3p1", icon: Reply, repeat: null, ask: "Write a calm public reply to a negative review that works without knowing its content: thank, regret, offer to sort it out directly. No excuses, no invented details." },
    { id: "k3p2", icon: Pin, repeat: null, ask: "Write a short notice for the shop window looking for weekend help. Leave tasks, hours, requirements and what is offered as open lines: do not invent them." },
    { id: "k3p3", icon: ListChecks, repeat: null, ask: "Write a closing-time checklist that fits most shops, cafés and restaurants, in the order people walk through the place." },
  ] },
  { id: "k4", icon: Briefcase, points: [
    { id: "k4p1", icon: Receipt, repeat: null, ask: "Write a friendly first payment reminder. Do not invent an invoice number, an amount, a date or earlier messages; say that the invoice number should be added." },
    { id: "k4p2", icon: MessageCircle, repeat: null, ask: "Write a first reply to an unhappy customer that works without knowing the complaint: acknowledge, apologise, promise to look into it. Promise nothing specific and invent no cause." },
    { id: "k4p3", icon: Mail, repeat: null, ask: "Write a short, kind message that turns down a business request without giving or inventing a reason." },
  ] },
  { id: "k5", icon: TrendingUp, points: [
    { id: "k5p1", icon: Reply, repeat: null, ask: "Write a short follow-up to a message that got no answer. Easy to answer with yes or no, no pressure, no invented details about the offer." },
    { id: "k5p2", icon: MessagesSquare, repeat: null, ask: "Give a reply to a customer who says they will think about it: respectful, keeps the conversation open, finds out what is still unclear, no pressure." },
    { id: "k5p3", icon: Phone, repeat: null, ask: "Write a short checklist for a first sales call: before, during, to finish. General, no assumptions about product or customer." },
  ] },
  { id: "k6", icon: Megaphone, points: [
    { id: "k6p1", icon: Lightbulb, repeat: null, ask: "Give five post ideas that work for almost any small business or project, one line each, with what to show. No assumptions about the product, the channel or dates." },
    { id: "k6p2", icon: Mail, repeat: null, ask: "Write a short welcome email for new subscribers or customers. Leave what they can expect as one open line; promise nothing and invent no offer." },
    { id: "k6p3", icon: Rocket, repeat: null, ask: "Write a launch checklist for a small product or offer in three phases: before, on the day, after. No dates, no channels assumed." },
  ] },
  { id: "k7", icon: Calculator, points: [
    { id: "k7p1", icon: Receipt, repeat: null, ask: "Write a short message asking a shop or supplier to send a missing invoice or receipt. Leave what was bought and the order number as open lines." },
    { id: "k7p2", icon: CalendarCheck, repeat: null, ask: "Write a checklist of papers people commonly collect for their tax return, grouped. Country-neutral, no tax advice, and say that what counts depends on where they live." },
    { id: "k7p3", icon: Search, repeat: null, ask: "Write a checklist of the places where recurring costs usually hide, to go through with a bank statement. No amounts, no advice on specific contracts." },
  ] },
  { id: "k8", icon: CodeXml, points: [
    { id: "k8p1", icon: ListChecks, repeat: null, ask: "Write a pre-release checklist for a small software team: code, data, rollout, afterwards. Stack-neutral." },
    { id: "k8p2", icon: Bell, repeat: null, ask: "Write a calm status update for users during an outage. Leave what is affected and what still works as open lines; invent no cause and no time." },
    { id: "k8p3", icon: Bug, repeat: null, ask: "List the edge cases a sign-up form should handle, grouped by field and by flow. Stack-neutral." },
  ] },
  { id: "k9", icon: Palette, points: [
    { id: "k9p1", icon: PanelsTopLeft, repeat: null, ask: "Write a one-page design brief template with short headings and one guiding question each. No example content." },
    { id: "k9p2", icon: ListChecks, repeat: null, ask: "Write a checklist for reviewing a screen or page design before handoff: clarity, reading, states, sizes." },
    { id: "k9p3", icon: Tag, repeat: null, ask: "Describe five methods for finding a product or business name, one line each, without proposing or inventing actual names." },
  ] },
  { id: "k10", icon: PenLine, points: [
    { id: "k10p1", icon: ListChecks, repeat: null, ask: "Give a simple outline that works for most articles and posts, with one line per part on what belongs there. No topic assumed." },
    { id: "k10p2", icon: Mail, repeat: null, ask: "Give three polite openings for a difficult email: for a problem, for a no, for a reminder. No invented situation." },
    { id: "k10p3", icon: Check, repeat: null, ask: "Explain one common grammar doubt of the interface language simply, with a test that always works and three example sentences: who and whom in English, das and dass in German." },
  ] },
  { id: "k11", icon: Presentation, points: [
    { id: "k11p1", icon: Lightbulb, repeat: null, ask: "Give five ways to open a lesson that work in most subjects and age groups, one line each. No subject assumed." },
    { id: "k11p2", icon: PenLine, repeat: null, ask: "Give phrases for encouraging written feedback on student work: what works, one next step, effort. General, no subject or student assumed." },
    { id: "k11p3", icon: Mail, repeat: null, ask: "Write a short, calm message from a teacher inviting a parent to talk. Name no problem, no child and no date: leave the topic as an open line." },
  ] },
  { id: "k12", icon: Heart, points: [
    { id: "k12p1", icon: Clipboard, repeat: null, ask: "Write a blank shift handover template in the S-B-A-R order with one guiding line per part. No patient data, no clinical content." },
    { id: "k12p2", icon: Users, repeat: null, ask: "Give phrases for talking with worried relatives: opening, explaining in plain words, handling questions you cannot answer. No medical content." },
    { id: "k12p3", icon: ListChecks, repeat: null, ask: "Write a personal checklist for getting through a care shift well: the evening before, at the start, during, at the end. No clinical tasks." },
  ] },
  { id: "k13", icon: Users, points: [
    { id: "k13p1", icon: MessagesSquare, repeat: null, ask: "Write a preparation sheet for a difficult conversation with a team member: before, opening sentence, during, ending. No invented situation." },
    { id: "k13p2", icon: ListChecks, repeat: null, ask: "Write an agenda template for a weekly team meeting with one line per item on what it is for. No times, no team size assumed." },
    { id: "k13p3", icon: Star, repeat: null, ask: "Explain in three parts how to give praise that lands, and give three sentence patterns to fill in. No invented person or event." },
  ] },
  { id: "k14", icon: Clipboard, points: [
    { id: "k14p1", icon: Bell, repeat: null, ask: "Write a short, friendly follow-up to a colleague or contact who has not answered. No invented topic, date or deadline: leave the topic as an open line." },
    { id: "k14p2", icon: Folder, repeat: null, ask: "Describe a simple folder structure and three rules for filing documents that lasts, for a small office or a household. Tool-neutral." },
    { id: "k14p3", icon: CalendarCheck, repeat: null, ask: "Write an event planning checklist in the order things have to happen: first decisions, booking, invitations, the day, afterwards. No event type, date or size assumed." },
  ] },
  { id: "k15", icon: GraduationCap, points: [
    { id: "k15p1", icon: Lightbulb, repeat: null, ask: "Give one short logic puzzle that needs no prior knowledge, without the answer. Offer the answer as the next step." },
    { id: "k15p2", icon: CalendarCheck, repeat: null, ask: "Write a study plan pattern for an exam week that works for any subject: how to split the days, what each day looks like, the day before. No dates or subjects invented." },
    { id: "k15p3", icon: FileText, repeat: null, ask: "Explain four techniques for remembering difficult terms, one line each, and a short routine for using them. No subject assumed." },
  ] },
  { id: "k16", icon: Search, points: [
    { id: "k16p1", icon: MessagesSquare, repeat: null, ask: "Take the most common interview question, give a structure for answering it and a pattern to fill in. Do not invent experience, years or employers." },
    { id: "k16p2", icon: FileText, repeat: null, ask: "Give three opening sentences for a cover letter as patterns with gaps. Do not invent experience, employers, roles or numbers." },
    { id: "k16p3", icon: Mail, repeat: null, ask: "Write a short, polite follow-up on a job application. Leave the role as an open line; invent no dates and no earlier contact." },
  ] },
  { id: "k17", icon: ChartColumn, points: [
    { id: "k17p1", icon: ListChecks, repeat: null, ask: "Write a checklist for planning a data analysis before touching the data: question, data, method, result. Field-neutral, tool-neutral, no invented study." },
    { id: "k17p2", icon: FileText, repeat: null, ask: "Write a one-page template for summarising a research paper: headings with one guiding line each. No example content, no invented paper." },
    { id: "k17p3", icon: Lightbulb, repeat: null, ask: "Explain the difference between correlation and causation in plain words, with one everyday illustration and three questions to ask before believing a cause. No invented statistics." },
  ] },
  { id: "k18", icon: Scale, points: [
    { id: "k18p1", icon: Mail, repeat: null, ask: "Write a short, polite message asking someone to send a document or a signed copy. Leave which document as one open line; invent no deadline, no reference number and no earlier contact." },
    { id: "k18p2", icon: AlignLeft, repeat: null, ask: "Explain six common contract terms in one plain line each. General meaning only, country-neutral; say that this is not legal advice." },
    { id: "k18p3", icon: ListChecks, repeat: null, ask: "Write a checklist of what to look for when reading any contract before signing: who, what, money, time, ending, open points. A reading aid, not legal advice; say so." },
  ] },
  { id: "k19", icon: CircleEllipsis, points: [
    { id: "k19p1", icon: Mail, repeat: null, ask: "Write a short, warm message declining an invitation without giving or inventing a reason." },
    { id: "k19p2", icon: QrCode, repeat: null, ask: "Explain in plain words how a QR code works: what it stores, how a phone reads it, why it still works when damaged, and one thing to check before opening a link." },
    { id: "k19p3", icon: ShoppingBag, repeat: null, ask: "Write a packing list for a weekend trip as a checklist, grouped. No destination, season or travellers assumed." },
  ] },
] as const;

export type Kind = typeof kinds[number];
export type Point = Kind["points"][number];
