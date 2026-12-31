// SPDX-License-Identifier: AGPL-3.0-or-later
// Keep the vocabulary with the labels. Unknown languages still get numeric dates and times.
export const SORT_LANGUAGES: Record<string, { due: RegExp; owed: RegExp; labels: string[] }> = {
  en: {
    due: /\b(mon|tues?|wed(?:nes)?|thur?s?|fri|sat(?:ur)?|sun)(?:day)?\b|\b(due|deadline|eod|end of (?:day|week)|this week|next week|today|tomorrow)\b/i,
    owed: /\b(call|ring|email|reply|respond|get back|chase|follow[- ]?up|send|owe)\b/i,
    labels: ["Sort without AI", "Has a date", "Follow up", "Not sorted, left as written"],
  },
  de: {
    due: /(?<!\p{L})(heute|morgen|übermorgen|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag|frist|fällig|diese woche|nächste woche)(?!\p{L})/iu,
    owed: /\b(anrufen|zurückrufen|antworten|rückmeldung|schreiben|nachfragen|senden|schicken|mailen)\b/i,
    labels: ["Ohne KI sortieren", "Mit Datum", "Rückmeldungen", "Nicht sortiert, unverändert"],
  },
  es: { due: /\b(hoy|mañana|lunes|martes|miércoles|jueves|viernes|sábado|domingo|plazo)\b/i, owed: /\b(llamar|responder|contestar|enviar)\b/i,
    labels: ["Ordenar sin IA", "Con fecha", "Seguimiento", "Sin ordenar"] },
  fr: { due: /\b(aujourd’hui|aujourd'hui|demain|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)\b/i, owed: /\b(appeler|répondre|relancer|envoyer)\b/i,
    labels: ["Trier sans IA", "Avec une date", "À relancer", "Non trié"] },
  pt: { due: /(?<!\p{L})(hoje|amanhã|segunda|terça|quarta|quinta|sexta|sábado|domingo|prazo)(?!\p{L})/iu, owed: /\b(ligar|responder|enviar|retornar)\b/i,
    labels: ["Ordenar sem IA", "Com data", "Retornos", "Sem classificação"] },
  hi: { due: /आज|कल|सोमवार|मंगलवार|बुधवार|गुरुवार|शुक्रवार|शनिवार|रविवार/, owed: /फ़ोन|फोन|जवाब|भेजना|संपर्क/,
    labels: ["बिना एआई के छाँटें", "तारीख", "जवाब देना है", "बिना छाँटे"] },
  ja: { due: /今日|明日|締切|期限|[月火水木金土日]曜/, owed: /電話|返信|連絡|送信/,
    labels: ["AIなしで整理", "日付あり", "要連絡", "未分類"] },
  zh: { due: /今天|明天|截止|[周星期][一二三四五六日天]/, owed: /电话|回复|联系|发送/,
    labels: ["不用 AI 整理", "有日期", "需跟进", "未分类"] },
};

export function sortLanguage(code: string) {
  return SORT_LANGUAGES[code.toLowerCase().split("-")[0]] ?? { due: null, owed: null, labels: SORT_LANGUAGES.en.labels };
}
