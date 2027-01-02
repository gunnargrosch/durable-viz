public class JavaStepChecks extends DurableHandler<Map<String, Object>, Map<String, Object>> {
    @Override
    public Map<String, Object> handleRequest(Map<String, Object> input, DurableContext context) {
        RetryStrategy retry = (error, attempt) -> {
            if (error instanceof IllegalArgumentException) {
                return RetryDecision.fail();
            }
            return RetryDecision.retry(Duration.ofSeconds(2));
        };
        WaitForConditionWaitStrategy<Map<String, Object>> strategy = (state, attempt) -> {
            if (attempt >= 5) {
                throw new RuntimeException("timed out");
            }
            return Duration.ofSeconds(5);
        };

        String validated = context.step("validate", String.class, stepCtx -> {
            if (input == null) {
                throw new IllegalArgumentException("input");
            }
            return "ok";
        }, StepConfig.builder().retryStrategy(retry).build());

        var polled = context.waitForCondition("poll", String.class, (state, stepCtx) -> {
            if (state.isEmpty()) {
                return WaitForConditionResult.continuePolling(state);
            }
            return WaitForConditionResult.stopPolling(state);
        }, config);

        // A check in the handler's own flow stays a condition
        if (input.containsKey("notify")) {
            context.step("notify", String.class, stepCtx -> {
                if (input.isEmpty()) {
                    return "none";
                }
                return "sent";
            });
        }

        // A lambda that uses the context is still read
        items.forEach(item -> {
            context.step("each", String.class, stepCtx -> "x");
        });
        return Map.of();
    }
}
