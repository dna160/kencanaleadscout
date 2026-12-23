/**
 * Automated messages to the person who wrote in (a customer) go out only when
 * Kabar Pesanan is live (notify_settings.live_mode = 'on'). In shadow or off
 * they are logged as skipped and never sent: shadow means salespeople only.
 * A reply typed by staff in Pesan is not automated and is not affected.
 */
import type { Sql } from "../db/client.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnySql = Sql | any;

export async function customerSendsLive(db: AnySql): Promise<boolean> {
  const [s] = await db<{ m: string | null }[]>`select live_mode as m from notify_settings where id = 1`;
  return s?.m === "on";
}

export const NOT_LIVE_SKIP = "shadow/off: tidak dikirim ke pelanggan";
