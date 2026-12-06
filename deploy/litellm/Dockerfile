# LiteLLM gateway for hosts without bind mounts (Render). docker-compose mounts the same file instead.
# Build context is the repository root.
FROM ghcr.io/berriai/litellm:main-latest
COPY litellm_config.yaml /app/config.yaml
CMD ["--config", "/app/config.yaml", "--port", "4000"]
