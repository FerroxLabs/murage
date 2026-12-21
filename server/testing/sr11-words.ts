// SR11 witnesses (MAIN-RULING n4:22120, words ESCALATE-SEAN n4:22121 (A)): the sentences written out, never imported from the code under test,
// so a witness goes RED on a build that shows other words.
export const W1 = "The engine did not confirm it stopped, so this chat stays busy until it does. You can continue in a new chat. If anything else has to wait for this chat, restart Murage.";
export const W1_LINE = `error: ${W1}`;
export const W3 = (engine: string) => `${engine} has not finished closing, so this chat stays busy until it does. You can continue in a new chat. If anything else has to wait for this chat, restart Murage.`;
export const W4 = (engine: string) => `${engine} has not finished closing in this chat, so this message was not sent. Try again in a moment, or continue in a new chat. If anything else has to wait for this chat, restart Murage.`;
export const RESTORE_NOT_CLOSED = "An engine that used this project folder has not finished closing, so the files were not restored. Restart Murage, then restore them.";
