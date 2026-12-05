FROM golang:1.26-alpine AS builder

WORKDIR /app

# Copy module dependencies
COPY go.mod go.sum ./
RUN go mod download

# Copy source
COPY . .

# Build the go-pusher binary
RUN CGO_ENABLED=0 GOOS=linux go build -ldflags="-w -s" -o /push ./cmd/push

# Use a scratch image for the absolute smallest footprint
FROM alpine:3.25

# Certificates required for HTTPS requests to ConvoSpan
RUN apk --no-cache add ca-certificates tzdata

# Create a non-root user
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

WORKDIR /app

# Copy the compiled binary and set permissions
COPY --from=builder /push /push
RUN chown -R appuser:appgroup /app /push

# Switch to non-root user
USER appuser

# The pusher serves no HTTP, so health is "the daemon process is running".
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD pgrep -x push > /dev/null

# Execution command defaults to daemon mode polling every 60 seconds
CMD ["/push", "--daemon", "--interval", "60s", "--limit", "100"]
