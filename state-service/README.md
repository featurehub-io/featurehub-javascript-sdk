# FeatureHub state service

Keeps an environment's features in Redis up to date with FeatureHub, for applications that only read them from there,
such as those using the FeatureHub PHP SDK. It is a small Node.js application built on the FeatureHub Node SDK and
`featurehub-store-redis`.

You do not need it if another application, using a FeatureHub SDK with its Redis store, already keeps the same
environment's features in the same Redis.

```bash
docker run --restart unless-stopped -p 8098:8098 \
  -e FEATUREHUB_EDGE_URL=https://app.featurehub.io/vanilla/my-id \
  -e FEATUREHUB_CLIENT_API_KEY='default/my-environment-id/my*key' \
  -e FEATUREHUB_REDIS_URL=redis://my-redis:6379 \
  featurehub/state-service:<version>
```

The image has the same version as the FeatureHub Node SDK (`featurehub-javascript-node-sdk`) it is released with.

| Variable                      |                                                                                                   |
|-------------------------------|---------------------------------------------------------------------------------------------------|
| `FEATUREHUB_EDGE_URL`         | required: the FeatureHub Edge URL                                                                 |
| `FEATUREHUB_CLIENT_API_KEY`   | required: a client evaluated API key (one containing a `*`), the same one the applications use. Only one: run a service for each environment |
| `FEATUREHUB_REDIS_URL`        | required: the Redis to write to ([Connecting to Redis](#connecting-to-redis))                      |
| `FEATUREHUB_REDIS_PREFIX`     | what the Redis keys start with, by default `featurehub`                                           |
| `FEATUREHUB_CONNECT_TYPE`     | `streaming` (the default), or `active` to poll. The service refuses to start with `passive`, which would not keep Redis up to date                                                    |
| `FEATUREHUB_CONNECT_INTERVAL` | how often to poll, such as `30s`; it must be more than 0                                                                  |
| `PORT`                        | where the health check listens, by default 8098: every path returns 200 when the service is ready |

Run one for each environment. Running several for the same environment is safe.

## Connecting to Redis

The URL can hold a username, a password and a database number, and `rediss://` (with two s's) connects with TLS:

```
rediss://my-user:my-password@my-redis:6380/0
```

Special characters in a username or password must be URL encoded. To keep them out of the URL, or for a private
certificate authority or a client certificate, set:

| Variable                         |                                                                   |
|----------------------------------|-------------------------------------------------------------------|
| `FEATUREHUB_REDIS_USERNAME`      | the username, if Redis has users; not needed for a password alone |
| `FEATUREHUB_REDIS_PASSWORD`      | the password, exactly as it is                                    |
| `FEATUREHUB_REDIS_TLS_CA_FILE`   | the CA certificate that signed the server's, if it is not public  |
| `FEATUREHUB_REDIS_TLS_CERT_FILE` | a client certificate, if Redis asks for one                       |
| `FEATUREHUB_REDIS_TLS_KEY_FILE`  | the client certificate's key                                      |

A username or password in the URL is used in preference to these. The files are PEM files, which the container's
`node` user must be able to read. The server's certificate is always verified.

The service exits if it cannot reach Redis when it starts, so run it with a restart policy, as above. If it loses the
connection later it reconnects, and its health check fails until it has. The health check also fails
until FeatureHub has answered, even if Redis already has features. If Redis comes back without the
features, FeatureHub's next update, whatever it is, writes them all again. Until then Redis has none, though the health
check passes; restarting the service writes them at once.

## Building it

It is built from the packages in this repository, so from the repository's root:

```bash
docker build -f state-service/Dockerfile -t featurehub/state-service:test .
pnpm --filter featurehub-state-service run test   # runs that image against a real Redis; needs Docker
```

[HOWTORELEASE.md](../HOWTORELEASE.md#the-state-service-image) says how to publish it.
