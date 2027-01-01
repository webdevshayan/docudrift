import { cookies } from "next/headers";

const SESSION_TTL = 7 * 24 * 60 * 60 * 1000;

export async function fetchUser(id: string) {
  const token = process.env.SESSION_SECRET;
  if (!token) throw new Error("no secret");
  return { id, tokenLength: token.length };
}

export async function validateToken(raw: string): Promise<boolean> {
  return raw.length > 10;
}

export function hashPassword(pw: string, salt: string) {
  return pw.length + salt.length;
}

export class AuthService {
  constructor(private readonly salt: string) {}
  verify(raw: string) {
    return raw.length > 0;
  }
}

export const dbUrl = process.env.DATABASE_URL;
export const apiKey = process.env["OPENROUTER_API_KEY"];
