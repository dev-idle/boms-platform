# One image for the API and the worker; the compose file chooses the command.
# The binaries are static and the email templates are embedded, so the runtime
# image holds only them and the CA certificates for Neon, PayPal and Cloudinary.
FROM golang:1.27.4-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/api ./cmd/api \
 && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/worker ./cmd/worker

FROM gcr.io/distroless/static-debian13:nonroot
COPY --from=build /out/ /app/
EXPOSE 8080 8081
ENTRYPOINT ["/app/api"]
