// Checks the enquiry form runs before leaving a step, with the server's own rules. Pure, so the tests cover it.
import { dialCode, toE164 } from './phone';

// '' when the phone is fine; otherwise the same sentence the server would send back.
export const phoneProblem = (country: string, phone: string) => toE164(dialCode(country), phone).problem ?? '';
