import { configured, serverDb } from './db';

// The daily billing check (REQUIREMENTS §24–27): creates dues, marks overdue ones, raises alerts and the
// suspend/reactivate tasks a person then confirms. Logs counts only, never customer details.
export async function dailyBilling(today?: string) {
  if (!configured) return null;
  const { data, error } = await serverDb().rpc('billing_tick', today ? { p_today: today } : {});
  if (error) {
    console.error('billing_tick failed:', error.code ?? 'unknown');
    throw new Error('billing_tick failed');
  }
  console.log('billing_tick', JSON.stringify(data));
  return data as Record<string, number>;
}
