import { KaiError } from '../errors.js';

export const refusalCode = /^(?:rate_limit|bad_model|lite_mode):/;

export function chatRefusal(code: unknown, message: string) {
  if (typeof code !== 'string') return;
  if (code.startsWith('rate_limit:')) return new KaiError('QUOTA', message);
  if (code.startsWith('bad_model:')) return new KaiError('QUOTA',
    "The site refused this model: it isn't available, or your remaining quota can't cover it. Try a cheaper model (kai models) or check kai quota.");
  if (code.startsWith('lite_mode:')) return new KaiError('MODEL_SWAP',
    'Economy Mode is on and the site refused this model. Use one of the Economy Mode models (kai models).');
}
