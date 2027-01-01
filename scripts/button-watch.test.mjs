// SPDX-License-Identifier: AGPL-3.0-or-later
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { msvcCommand } from "./build-engine-exclusion.mjs";
import { removeTempDirSync } from "../server/testing/cleanup.ts";

// Run the actual Windows hooks and release path with the desktop active,
// the driver gone and every queried input down until an up lands. Record the
// ups that pass our hooks, over the same repeated passes as the observer.
const root = mkdtempSync(join(tmpdir(), "button-watch-"));
const binary = join(root, "events.exe");
afterAll(() => removeTempDirSync(root));
beforeAll(() => {
  const source = readFileSync("native/engine-exclusion/exclusion.c", "utf8");
  function section(start, end) {
    const from = source.indexOf(start);
    return source.slice(from, source.indexOf(end, from));
  }
  const input = `
#include <stdbool.h>
#include <stdio.h>
#include <ctype.h>
#include <string.h>
#define CALLBACK
#define ARRAYSIZE(a) (sizeof(a)/sizeof((a)[0]))
typedef unsigned DWORD, UINT, WORD, WPARAM, HANDLE, ULONGLONG;
typedef int LRESULT, napi_value, napi_env, napi_callback_info;
typedef void *LPARAM;
typedef struct { DWORD flags, dwExtraInfo, vkCode; } MSLLHOOKSTRUCT, KBDLLHOOKSTRUCT;
typedef struct { DWORD type; struct { DWORD dwFlags, dwExtraInfo, wVk; } mi, ki; } INPUT;
enum { HC_ACTION=0, WM_MOUSEMOVE=512, LLMHF_INJECTED=1, LLKHF_INJECTED=16,
       LLKHF_LOWER_IL_INJECTED=2, LLKHF_UP=128, VK_LSHIFT='s', VK_LCONTROL='c',
       VK_LMENU='a', VK_LWIN='w', INPUT_MOUSE=0, INPUT_KEYBOARD=1,
       KEYEVENTF_KEYUP=2, KEYEVENTF_EXTENDEDKEY=1, WAIT_OBJECT_0=0 };
#define CallNextHookEx(...) 0
#define GetAsyncKeyState(vk) ((vk) == 0xE8 || up_landed[vk] ? 0 : 0x8000)
#define WaitForSingleObject(driver, ms) WAIT_OBJECT_0
#define button_active_desktop() true
#define pump_button() ((void)0)
#define make_int(env, n) (n)
#define make_bool(env, b) (b)
#define requested_part(env, info, mask) (info)
static bool up_landed[256];
static int drops;
static UINT SendInput(UINT count, INPUT *in, int size);
${section("static struct {\n  HANDLE driver;", "static bool button_active_desktop")}
${section("static LRESULT CALLBACK button_event", "static napi_value watch_button")}
${section("static napi_value poll_button", "static DWORD requested_part")}
${section("static napi_value button_down(", "// processStart(pid):")}
static bool late_up, late_key;
static UINT SendInput(UINT count, INPUT *in, int size) {
  INPUT up = in[count - 1];
  if (up.type == INPUT_MOUSE) {
    if (late_up) {
      MSLLHOOKSTRUCT other = {LLMHF_INJECTED};
      button_event(HC_ACTION, mouse_watch.up, &other);
    }
    MSLLHOOKSTRUCT e = {LLMHF_INJECTED, up.mi.dwExtraInfo};
    if (!button_event(HC_ACTION, mouse_watch.up, &e)) {
      putchar('b');
      if (drops > 0) drops--;
      else up_landed[mouse_watch.button] = true;
    }
  } else {
    if (late_key) {
      KBDLLHOOKSTRUCT other = {LLKHF_INJECTED | LLKHF_UP, 0, up.ki.wVk};
      modifier_event(HC_ACTION, 0, &other);
    }
    KBDLLHOOKSTRUCT e = {LLKHF_INJECTED | LLKHF_UP, up.ki.dwExtraInfo, up.ki.wVk};
    if (!modifier_event(HC_ACTION, 0, &e)) {
      putchar(e.vkCode);
      if (drops > 0) drops--;
      else up_landed[e.vkCode] = true;
    }
  }
  return count;
}
int main(int argc, char **argv) {
  mouse_watch.down = 513;
  mouse_watch.up = 514;
  mouse_watch.button = mouse_watch.tag = 1;
  mouse_watch.eligible = 31;
  for (char *p = argv[1]; *p; p++) {
    if (*p == '!') late_up = true;
    else if (*p == '?') late_key = true;
    else if (*p == '-') drops++;
    else if (*p == 'p') {
      KBDLLHOOKSTRUCT e = {0, 0, VK_LSHIFT};
      modifier_event(HC_ACTION, 0, &e);
    }
    else if (strchr("mdub", *p)) {
      MSLLHOOKSTRUCT e = {*p == 'b' ? 0 : LLMHF_INJECTED};
      button_event(HC_ACTION, *p == 'm' ? WM_MOUSEMOVE : *p == 'u' ? 514 : 513, &e);
    } else {
      KBDLLHOOKSTRUCT e = {LLKHF_INJECTED | (isupper(*p) ? LLKHF_UP : 0), 0, tolower(*p)};
      modifier_event(HC_ACTION, 0, &e);
    }
  }
  int press;
  for (int pass = 0; pass < 5 && (press = poll_button(0, 0)) > 0 && driver_gone(0, 0); pass++)
    for (int bit = 1; bit <= 16; bit <<= 1)
      if ((press & bit) && button_down(0, bit) && !release_button(0, bit)) break;
  if (poll_button(0, 0) > 0) putchar('*'); // A landed up must end our claim.
}
`;
  if (process.platform === "win32") {
    const file = join(root, "events.c");
    writeFileSync(file, input);
    const cl = msvcCommand("cl.exe", ["/nologo", "/std:c11", "/MT", "/Fe" + binary, file]);
    execFileSync(cl.command, cl.args, { cwd: root, windowsVerbatimArguments: cl.verbatim, windowsHide: true });
  } else {
    execFileSync("cc", ["-std=c11", "-Wall", "-Werror", "-x", "c", "-", "-o", binary], { input });
  }
});

// m = injected move, d/u = injected button down/up, b = physical down, p = physical left Shift down.
// - = Windows drops one of our ups after our hook passed it on.
// Lowercase modifiers are downs, uppercase are ups. Each run is one action.
it.each([
  ["mdm", "b"], ["mdmud", ""], ["mdmumd", ""], ["mdmb", ""],
  ["mdm!", ""], // Another up arrives between the final state read and our tagged up.
  ["pmdm", "b"], ["smdmp", "b"], ["pcmdm", "bc"],
  ["mdm-", "bb"], ["mdm--", "bbb"], ["scmdm-", "bbsc"], ["scmdm--", "bbbsc"],
  ["scmdm", "bsc"], ["scmdmu", ""], ["scmdmud", ""],
  ...["s", "c", "a", "w"].flatMap(key => [
    [key + "mdm", "b" + key],
    [key + "mdmud", ""],
    [key + "mdmu" + key.toUpperCase() + key + "md", ""],
    [key + "mdm" + key.toUpperCase() + key, "b"],
    [key + key.toUpperCase() + key + "mdm", "b"],
    ["mdm" + key, "b"], // Pressed after our button: not part of our chord.
    [key + "mdm?", "b"], // Its up arrives just before our tagged key-up.
  ]),
])("driver loss after %s releases only %j", (events, expected) => {
  expect(execFileSync(binary, [events], { encoding: "utf8", windowsHide: true })).toBe(expected);
});
