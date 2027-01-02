FROM public.ecr.aws/docker/library/node:22-alpine
WORKDIR /app
COPY worker.mjs .
EXPOSE 8080
# Lambda snapshots the running process after it starts.
CMD ["node", "worker.mjs"]
