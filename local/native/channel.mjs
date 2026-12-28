// The form, scheduler and delivery worker must agree even on imported partial settings.
export const defaultOfflineRounds = 2
const required = {
  telegram: ['telegram_bot_token', 'telegram_chat_id'],
  webhook: ['webhook_url'],
  email: [
    'email_smtp_host',
    'email_smtp_username',
    'email_smtp_password',
    'email_smtp_from_address',
    'email_smtp_recipients',
  ],
}
export const populated = (values, key) => typeof values[key] === 'string' && !!values[key].trim()
export const configured = (values) =>
  Object.hasOwn(required, values.notification_method) &&
  required[values.notification_method].every((key) => populated(values, key))
