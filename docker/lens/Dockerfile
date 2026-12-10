# LiteLLM Lens, mirrored unchanged from the published image so the stack pulls it
# from Amazon ECR only. The release must fit the pinned LiteLLM: the dashboard of
# LiteLLM 1.113 needs Lens 0.13.0 or later. The pin is moved by hand, together
# with the ClickHouse pin (docker/lens/clickhouse/Dockerfile).
FROM ghcr.io/berriai/lens:0.15.0@sha256:04adc1f3595db45c53c31039778838f4f3e0f568dc80aba70bd65324c4523029
# The user of the published image, stated here so that a scan of this file sees it.
USER 65532:65532
