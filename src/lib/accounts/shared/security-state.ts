/** The state a Security-page form holds (PLAT-0021). Plain data: it carries the QR code and the manual key only to the person who is setting the authenticator up. */
export type SecurityState =
  | { status: "idle" }
  | { status: "error"; message: string; field?: string }
  | { status: "success"; message: string }
  | { status: "enroll"; factorId: string; qr: string; secret: string; message?: string };
export const idleSecurity: SecurityState = { status: "idle" };
