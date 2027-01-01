import { expect } from "vitest";
import type { Message } from "../store.ts";

export async function sendUnsignedRoomMessage(url: string, groupId: string, text: string) {
  const response = await fetch(`${url}/api/groups/${groupId}/messages`, {
    method: "POST", headers: { "content-type": "application/json", "x-murage-door-token": process.env.MURAGE_TEST_DOOR_TOKEN! },
    body: JSON.stringify({ text }),
  });
  expect(response.status).toBe(202);
}

export async function transcriptReaders(url: string, threadId: string) {
  const proof = process.env.MURAGE_TEST_DOOR_TOKEN!;
  const read = async (signed: boolean) => {
    const response = await fetch(`${url}/api/threads/${threadId}/messages?limit=200`, {
      headers: { "x-murage-door-token": proof,
        ...(signed ? { "x-murage-companion": "1", "x-murage-companion-token": proof, "x-murage-paired-profile": proof } : {}) },
    });
    expect(response.status).toBe(200);
    return (await response.json() as { messages: Message[] }).messages;
  };
  return { signed: await read(true), unsigned: await read(false) };
}
