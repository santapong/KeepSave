# Build only in a reviewed operator build workflow. The supervisor cannot build
# or pull images. Enroll the resulting immutable registry digest before use.
FROM golang:1.27.5@sha256:3e9fdd830830e9c6005d172aefd8a14aa1fd193c9975c6cb244b7810173f6d1a AS builder
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY internal/runner ./internal/runner
COPY cmd/keepsave-connector ./cmd/keepsave-connector
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /keepsave-connector ./cmd/keepsave-connector
FROM scratch
COPY --from=builder /keepsave-connector /keepsave-connector
USER 65532:65532
ENTRYPOINT ["/keepsave-connector"]
