# Build context is the repo root.
FROM node:22-alpine
RUN apk add --no-cache git
WORKDIR /app
COPY packages/demo-runner/src ./src
# Fallback app if DEMO_REPO_URL is not set
COPY packages/sample-app ./template
ENV TEMPLATE_DIR=/app/template WORK_DIR=/work/app
EXPOSE 4000 4100
CMD ["node", "--experimental-strip-types", "--no-warnings", "src/runner.ts"]
