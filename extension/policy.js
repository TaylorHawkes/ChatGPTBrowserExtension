// When "Do it" stops to ask before an action that can't be undone.
//
// Smart (default): if the user's request names the step ("...and save",
// "book a table", "unsubscribe me", "delete Call the dentist"), just do it.
// Still ask before paying, before sending or posting something ChatGPT wrote,
// before deleting or closing an account, and before anything the user didn't ask for.
//
// Just do it: only ask before paying, and before deleting or sending something
// the user didn't ask for (that's what a malicious page would try to trigger).
//
// "Did the user ask for it" is decided here from the user's own words, never by
// the model, so text on a web page can't talk its way past a question.
// (Plain syntax on purpose: unit-tested with an old Node too.)

export const PAY_RE = /\b(buy( it)?( now)?|purchase|pay( now)?|place (your |my |the )?order|complete (your |my |the )?(order|purchase|payment)|confirm (and pay|payment|purchase)|checkout and pay|start (my |your |a )?(free )?trial)\b/i;
// "post", "reply", "comment" and "share" only as the button's first word ("Like post by marta" isn't posting).
export const SEND_RE = /^\W*(post|reply|comment|share)\b|\b(send|publish|tweet|submit (a |your |my )?review)\b/i;
export const ACCOUNT_RE = /\b(delete|close|deactivate|terminate|remove) (my |your |the |this )?account\b/i;
export const DELETE_RE = /\b(delete|remove|erase|discard|trash|clear all|empty (the )?trash)\b/i;

// [what the button says, what the user's request must say for it to count as asked for]
const FAMILIES = [
  // Unsubscribe pages usually end with "Update preferences" or "Save".
  [/\b(save|apply|update|done)\b/i, /\b(save|apply|update|change|set|switch|turn (on|off)|enable|disable|edit|rename|unsubscribe|opt[- ]?out)\b/i],
  [/\b(submit|send|confirm|continue|next|finish|complete|request|apply|go)\b/i, /\b(submit|send|order|buy|purchase|apply|register|sign (me )?up|book|reserve|request|confirm|complete|finish|file|enroll|rsvp|enter me|unsubscribe|opt[- ]?out)\b/i],
  [/\b(book|reserve|reservation|schedule)\b/i, /\b(book|reserve|reservation|table for|appointment|schedule)\b/i],
  [/\b(sign ?up|register|create (an |my |your )?(account|membership|profile)|join|enroll|get started)\b/i, /\b(sign (me )?up|register|join|enroll|create (an |a |my )?(account|membership|profile)|membership)\b/i],
  [/\b(unsubscribe|opt[- ]?out)\b/i, /\b(unsubscribe|opt[- ]?out|stop (getting|receiving|sending)|no more)\b/i],
  [/\bcancel/i, /\b(cancel|end|stop)\b/i],
  [/\b(like|follow|upvote|star|favou?rite|heart|subscribe)\b/i, /\b(like|follow|upvote|star|favou?rite|heart|subscribe)\b/i],
  [/\b(order|add to (cart|bag|basket))\b/i, /\b(order|buy|purchase|get me|add .{0,40}to (my |the )?(cart|bag|basket))\b/i],
  [DELETE_RE, /\b(delete|remove|erase|discard|trash|clear|get rid of)\b/i],
  [SEND_RE, /\b(send|post|publish|reply|respond|comment|tweet|share|message|e-?mail|review)\b/i],
  [ACCOUNT_RE, /\b(delete|close|deactivate|terminate|remove|cancel) (my |the )?account\b/i],
];

// Did the user's request ask for this step?
export function requested(task, label, action) {
  task = String(task || '');
  label = String(label || '');
  const typed = action && action.type === 'type' ? String(action.text || '').trim() : '';
  // Typing exactly what the user dictated ("add 'Pay rent' to my todos").
  if (typed.length >= 2 && task.toLowerCase().indexOf(typed.toLowerCase()) >= 0) return true;
  // The user named this control ("turn on dark mode" → the "Dark mode" switch).
  const words = label.toLowerCase().match(/[a-z0-9]+/g) || [];
  const have = new Set(task.toLowerCase().match(/[a-z0-9]+/g) || []);
  if (words.length && words.length <= 4 && words.some(w => w.length > 2) && words.every(w => have.has(w))) return true;
  return FAMILIES.some(f => f[0].test(label) && f[1].test(task));
}

// Returns null (go ahead) or the reason to ask: 'pay' | 'send' | 'account' | 'unrequested'.
export function askReason({ task, label, action, mode }) {
  label = String(label || '');
  if (PAY_RE.test(label)) return 'pay';
  const asked = requested(task, label, action);
  if (mode === 'jfdi') {
    if (!asked && (DELETE_RE.test(label) || SEND_RE.test(label) || ACCOUNT_RE.test(label))) return 'unrequested';
    return null;
  }
  if (!asked) return 'unrequested';
  if (ACCOUNT_RE.test(label)) return 'account';
  if (SEND_RE.test(label)) return 'send';
  return null;
}
