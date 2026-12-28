// On macOS /home resolves under /System, so it cannot model an ordinary user folder.
export const posixHomes = process.platform === "darwin" ? "/Users" : "/home";
