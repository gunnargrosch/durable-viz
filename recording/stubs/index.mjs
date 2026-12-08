/**
 * Stand-in for the functions the examples invoke (InventoryFunction,
 * fulfillment-service and the others). It echoes its input, and throws when
 * the input asks for a failure so recordings can include failed invokes.
 */

// Callers that decode the result as a string instead of an object.
const STRING_RESULTS = new Set(['notify-fn', 'notify-async-fn'])

export const handler = async (event) => {
  const functionName = process.env.AWS_LAMBDA_FUNCTION_NAME
  if (event && event.fail === true) {
    throw new Error(`Stub ${functionName} failed on request`)
  }
  if (STRING_RESULTS.has(functionName)) return `${functionName} done`
  return { ok: true, function: functionName, received: event ?? null }
}
