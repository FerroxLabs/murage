// SPDX-License-Identifier: AGPL-3.0-or-later

/** A blocked web step stays in the selected browser. Each transport names its existing owner control. */
export function computerHandoverMounted(extension: boolean): string {
  const control = extension ? "Pause in Murage for Chrome first" : "use Take control";
  return ` If a browser tool reports tab_gone twice, or the site blocks automation (a captcha page, a bot check or a 403), stop and ask the owner to do that step in the browser (${control}). For any other web step the browser tools cannot do, use the computer tools on the browser window when you have them.`;
}
