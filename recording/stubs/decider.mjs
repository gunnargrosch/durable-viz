/**
 * Stand-in for a Strands Decider model, for the AI examples. The decider extension
 * calls it through lambda_transport (lambdaTransport in JavaScript), which sends
 *   { model, state, questions: { answer: { type, instructions, ... } } }
 * and expects { answers: { answer: ... } }.
 *
 * It answers from the text of the request, so a recording can take either branch:
 *   - a yes-or-no question is "yes" (0.95) when the text mentions a human, else "no" (0.05)
 *   - a choice is the first option that the text mentions, else the first option
 */
export const handler = async (event) => {
  const state = String(event?.state ?? '').toLowerCase()
  const answers = {}
  for (const [key, question] of Object.entries(event?.questions ?? {})) {
    if (question.type === 'noul') {
      answers[key] = { type: 'noul', noul: state.includes('human') ? 0.95 : 0.05 }
    } else if (question.type === 'choice') {
      const options = Object.keys(question.criteria ?? {})
      const named = options.find((option) => state.includes(option.toLowerCase()))
      answers[key] = { type: 'choice', choice: named ?? options[0] }
    } else {
      throw new Error(`The decider stub does not answer ${question.type} questions`)
    }
  }
  return { answers }
}
