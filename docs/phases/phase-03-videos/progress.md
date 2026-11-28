# phase-03-videos — Progress

**Status:** completed
**SIs:** 12/12 completed

### SI-03.1 — Infra: broker de fila, object storage e FFmpeg no ambiente Docker
- **Status:** completed
- **Tests:** no tests (Infra) — 6/6 ACs verificados manualmente (stack healthy, PONG, noeviction, bucket privado 403, minio-init idempotente, ffprobe/ffmpeg 5.1.9)
- **Observations:**
  - **CORS (desvio do mecanismo, per doc oficial MinIO via context7):** MinIO não implementa `PutBucketCors`; CORS é global via `MINIO_API_CORS_ALLOW_ORIGIN=http://localhost:3001`. Verificado: preflight `204` e `Access-Control-Expose-Headers` inclui `Etag` e `Content-Range`.
  - **Multiparts incompletos (desvio do mecanismo):** a ação de lifecycle `AbortIncompleteMultipartUpload` não é suportada pelo MinIO; usada a limpeza nativa `MINIO_API_STALE_UPLOADS_EXPIRY=24h`. A reconciliação do SI-03.10 continua sendo a primeira linha de limpeza.
  - **Healthcheck do MinIO:** as imagens Chainguard são distroless (sem shell/curl); criado `docker/minio.Dockerfile` (minio + binário `mc` do minio-client, ambos fixados por digest) para `healthcheck: mc ready local`. `minio-init` roda um único comando (`mc mb --ignore-existing`); buckets do MinIO já nascem privados.
  - Variáveis de S3/fila adicionadas ao `.env.example` e ao `.env` local (gitignored); `MINIO_ROOT_USER/PASSWORD` derivam de `S3_ACCESS_KEY/S3_SECRET_KEY` por interpolação do Compose.
  - Ambiente do host: a porta 5432 estava ocupada por outro projeto (`adk-postgres-1`); o Rodrigo pausou os outros projetos para liberar.

### SI-03.2 — Configuração e StorageModule (clientes S3 interno/público)
- **Status:** completed
- **Tests:** 21 passing (4 suites); `tsc --noEmit` OK; ESLint OK nos arquivos do SI
- **Observations:**
  - `npm install` resolveu `@aws-sdk/client-s3` e `@aws-sdk/s3-request-presigner` em `^3.1161.0` (dentro do range `^3.1156.0` de `library-refs.md`).
  - **Semântica do MinIO ≠ AWS no abort:** `AbortMultipartUpload` é idempotente no MinIO (OK num abort repetido e até para `UploadId` inexistente; verificado empiricamente), enquanto a AWS responde `NoSuchUpload`. O service mapeia `NoSuchUpload` para `false` (caminho AWS); o teste afirma só o que vale nos dois: abort repetido não lança. `ListParts` após abort responde `NoSuchUpload` nos dois (AC verificado).
  - Fix loop: 1 tentativa — teste com premissa AWS no abort duplicado + erro de tipo `Buffer` → `fetch` body (TS `BodyInit`), resolvido com `Uint8Array.from`.
  - `VIDEO_UPLOAD_PART_SIZE_BYTES` validado com mínimo de 5 MiB (mínimo de parte do S3) — restrição extra, coerente com TD-02.
  - Aviso do Node no Jest (`--localstorage-file was provided without a valid path`) é pré-existente e não afeta os testes; fora do escopo.

### SI-03.3 — Entidade Video, migration e gerador de slug
- **Status:** completed
- **Tests:** 74 passing (14 suites: 4 do SI + 10 suites existentes afetadas pela relação `Channel.videos`); `tsc --noEmit` OK; ESLint 0 erros
- **Observations:**
  - Migration `1793820510679-CreateVideos` gerada pela CLI (`migration:generate`) contra o banco no estado das 2 migrations anteriores; AC de run/revert verificado também pela CLI no banco de dev (cria e remove tabela + enum `video_status`).
  - A relação nos dois lados (`Channel.videos`) exigiu incluir `Video` no array `ALL_ENTITIES` de 10 specs existentes (auth, channels, users) e `DELETE FROM "videos"` no `cleanAllTables`. **Follow-up fora de escopo:** esse array está duplicado em 10+ arquivos; centralizá-lo no `src/test/create-test-data-source.ts` evitaria o mesmo ajuste a cada nova entidade.
  - Colunas de data do `Video` usam `timestamptz` (conforme o Data Model); as entidades das fases 01–02 usam `timestamp` sem fuso — divergência pré-existente, não alterada.
  - Avisos pré-existentes fora do escopo: `pg` `DeprecationWarning` (client.query concorrente) nas suites de DB e 23 warnings `no-unsafe-argument` em `auth.service*.spec`.

### SI-03.4 — Endpoint POST /videos (pré-cadastro do rascunho + início do multipart)
- **Status:** completed
- **Tests:** 31 passing (25 em 4 suites unit/integration + 6 no e2e `test/videos-initiate-upload.e2e-spec.ts`); `tsc --noEmit` OK; ESLint 0 erros nos arquivos do SI
- **Observations:**
  - **MinIO não lista multiparts por prefixo:** `ListMultipartUploads` só devolve uploads quando o `Prefix` é a chave exata (verificado empiricamente). A limpeza dos testes aborta os multiparts a partir dos `upload_id` gravados em `videos`, e o "nenhum multipart aberto" do cenário 2.2 do spec é garantido pela ordem do service (tipo/tamanho validados antes de tocar DB e storage), coberto no unit test e pela ausência de registro no e2e.
  - Criado `test/helpers/videos-e2e.helpers.ts` (bootstrap com pipe/filtros do `main.ts`, reset de storage/tabelas/throttler e usuário confirmado com login) para reuso nos e2e de SI-03.5, SI-03.6 e SI-03.11.
  - `videos.module.spec.ts` (SI-03.3) atualizado: o módulo agora importa `StorageModule`/`ChannelsModule` e precisa do `ConfigModule` global com `storage`/`videos`.
  - `ChannelsService` já era exportado por `ChannelsModule`; só `findByUserId` foi acrescentado. Usuário sem canal gera `Error` genérico (500), pois o Error Catalog não prevê esse caso e todo usuário nasce com canal.
  - **Follow-up fora de escopo:** a detecção de violação `23505` por coluna está duplicada entre `channels.service.ts` e `video-uploads.service.ts`; vale extrair para um util comum.

### SI-03.5 — Endpoints de partes do upload: URLs assinadas, retomada e cancelamento
- **Status:** completed
- **Tests:** 44 passing (37 nas suites unit + integration de `VideoUploadsService` + 7 no e2e `test/videos-upload-parts.e2e-spec.ts`); `tsc --noEmit` OK; ESLint 0 erros
- **Observations:**
  - `findOwnDraft` faz uma única query com filtro pela relação (`where: { id, channel: { user_id } }`), conforme a Authorization Matrix — inexistente e alheio dão o mesmo `404` sem consultar o canal antes. Draft sem `upload_id` é tratado como `INVALID_VIDEO_STATE`.
  - `cancel` não apaga o rascunho se o abort falhar por outro motivo que não `NoSuchUpload` (o erro propaga); com `NoSuchUpload` (ou abort idempotente do MinIO) o rascunho é removido.
  - Os DTOs de resposta ganharam `@ApiProperty` em todos os campos, por `.claude/rules/nestjs-dtos.md`; isso incluiu corrigir o `InitiateUploadResponseDto` do SI-03.4, que tinha ficado só com JSDoc.
  - `listUploadedParts` deixa propagar `NoSuchUpload` (500) se o multipart expirou pelo `MINIO_API_STALE_UPLOADS_EXPIRY` antes da reconciliação do SI-03.10 — caso não previsto no Error Catalog.

### SI-03.6 — Endpoint POST /videos/:id/upload/complete e publicação do job de processamento
- **Status:** completed
- **Tests:** 69 passing (51 em 6 suites unit/integration + 18 nos 3 e2e de vídeos — `videos-upload-complete` novo, `videos-upload-parts` e `videos-initiate-upload` re-rodados porque o helper compartilhado e o `AppModule` mudaram); `tsc --noEmit` OK; ESLint 0 erros
- **Observations:**
  - **Versões:** `library-refs.md` não fixa versões. `npm install` trouxe `@nestjs/bullmq@12.0.0`, que é ESM-only (`"type": "module"`) e incompatível com o build CommonJS/ts-jest do projeto; fixado `@nestjs/bullmq@^11.0.5` (peer `@nestjs/core ^10 || ^11`, CJS) com `bullmq@^6.7.0`.
  - **`ioredis` explícito:** no `bullmq` 6 o `ioredis` virou peer dependency opcional; sem ele o `Queue` falha ao conectar (`BullMQ could not load the optional 'ioredis' package`). Adicionado `ioredis@^5.11.1` às dependências. Fix loop: 1 tentativa.
  - **Desvio no teste do `QueueModule`:** o plano previa testar `MissingBullSharedConfigurationError` na falta do `forRootAsync`, mas no `@nestjs/bullmq` 11 esse erro só ocorre para `configKey` nomeado; com a config padrão a fila cai silenciosamente em `localhost:6379`. O teste passou a afirmar que a fila registrada recebe host/porta/prefixo do `queueConfig` (o que pega a regressão real), também em `video-queue.module.spec.ts`.
  - `QueueModule` foi registrado no `AppModule` (infra global); `VideosModule` importa `VideoQueueModule`. Suites que compilam `VideosModule` isolado precisam de `QueueModule` + `queueConfig` (spec do módulo e integration spec atualizados).
  - A transição `draft → processing` é um `UPDATE ... WHERE status = 'draft'`; se outra conclusão concorrente venceu (`affected = 0`), responde `409 INVALID_VIDEO_STATE` sem enfileirar.
  - Se o `HeadObject` não encontrar o objeto logo após um `CompleteMultipartUpload` bem-sucedido, o service lança `Error` genérico (500) — caso não previsto no Error Catalog. No `VIDEO_TOO_LARGE`, o vídeo fica `draft` com o `upload_id` já consumido, como prevê o contrato; a limpeza fica com o SI-03.10.
  - `putToPresignedUrl` e `getVideoProcessingQueue` foram para `test/helpers/videos-e2e.helpers.ts`; `resetVideosState` agora também faz `obliterate` da fila. O e2e do SI-03.5 manteve sua cópia local de `putToPresignedUrl` (não alterado).

### SI-03.7 — Infra: entrypoint e container do video worker
- **Status:** completed
- **Tests:** 1 passing (`src/worker.module.spec.ts`) + 2 specs de módulo re-rodados (`videos.module`, `queue.module`) por causa do refactor do `AppModule`; `tsc --noEmit` OK; ESLint 0 erros; `npm run build` gera `dist/main.js` e `dist/worker.js`
- **Observations:**
  - **Configuração raiz compartilhada:** `ConfigModule.forRoot` (namespaces + `envValidationSchema`) e `TypeOrmModule.forRootAsync` foram extraídos para `src/config/root-modules.ts` e passaram a ser importados por `AppModule` e `WorkerModule`, para que um namespace novo não fique faltando em um dos dois processos. O comportamento do `AppModule` não muda.
  - O teste do `WorkerModule` conecta no DB real (o `forRootAsync` conecta no `init`), mas mantém o sufixo `.spec.ts` previsto no plano e já usado pelos specs de módulo existentes (`videos.module.spec.ts`). Ele afirma DataSource inicializado, `StorageService` resolvido e ausência de `HttpAdapter`.
  - ACs verificados no Docker: o container sobe e o log termina em `Video worker started` sem erro de DI; `ports=[]`; o `docker compose stop` levou 1,4 s (sem SIGKILL) e não deixou erro de conexão no log. **Parcial:** o container sai com `Exited (1)` porque o `npm run` reporta `npm error signal SIGTERM` quando o filho recebe o sinal. É ruído do wrapper `npm` no modo dev; `start:worker:prod` (`node dist/worker`) não passa pelo npm. Follow-up: `init: true` ou chamar `nest`/`node` direto no `command`.
  - **Risco de `dist/` compartilhado (follow-up):** `start:dev` (API) e `start:worker:dev` (worker) compilam com `deleteOutDir: true` no mesmo `dist/` do volume montado. Se a API estiver em watch, a subida do worker apaga o `dist/` dela, e vice-versa. Hoje a API só roda sob demanda (o container fica em `tail -f`). Uma saída é dar ao worker um `outDir` próprio via `--path tsconfig.worker.json`.
  - A primeira compilação em watch dentro do container levou cerca de 3 min (bind mount no Windows); a inicialização do Nest em si leva menos de 1 s.

### SI-03.8 — Serviço de mídia: extração de metadados e thumbnail com ffprobe/ffmpeg
- **Status:** completed
- **Tests:** 8 passing (3 suites: unit `thumbnailTimestamp` ×4, `MediaModule` compilation, integration ffprobe/ffmpeg reais sobre URL assinada interna do MinIO ×3) + `worker.module.spec` re-rodado (config raiz mudou); `tsc --noEmit` OK; ESLint 0 erros
- **Observations:**
  - **Timeouts configuráveis:** criado o namespace `media` (`src/config/media.config.ts`) com `MEDIA_PROBE_TIMEOUT_MS` (default 600000) e `MEDIA_THUMBNAIL_TIMEOUT_MS` (default 120000), validados no `envValidationSchema` e carregados em `root-modules.ts`. O plano não nomeava as variáveis; elas não constam no `.env.example` (as `VIDEO_*` também não).
  - **`InvalidMediaError` só para saída ≠ 0 do ffprobe:** timeout (processo morto por sinal) e binário ausente (`ENOENT`) são relançados como estão, para continuarem retentáveis (`PROCESSING_FAILED`) em vez de virarem falha terminal. Limitação: o ffprobe também sai com código ≠ 0 quando a URL responde 403 ou o storage está fora, e esse caso vira `INVALID_MEDIA`. Distinguir exigiria ler o stderr; fica como follow-up para o SI-03.9 avaliar.
  - Fix loop: 1 tentativa. O guard usava `instanceof Error`, que é falso no sandbox do Jest para erros criados pelo `child_process` (realm do Node). Foi trocado por uma checagem estrutural (`code` numérico).
  - A thumbnail sai via `pipe:1` (stdout) e o probe/ffmpeg leem pela URL assinada, então nada do original é gravado em disco no serviço. Só o *setup* do teste gera o vídeo `testsrc` num diretório temporário, que é apagado logo depois do upload.
  - O ffmpeg recebeu `-v error` além dos args do plano, para que logs de progresso não encham o buffer de stderr.

### SI-03.9 — Processor do job process-video (metadados, thumbnail e status terminal)
- **Status:** completed
- **Tests:** 36 passing nas suites afetadas: as 4 do SI (`video-processing.service.spec`, `.service.integration-spec`, `.processor.spec`, `.module.spec`) + `worker.module.spec`, as 3 de `src/media` e `video-processing.producer.integration-spec`; `tsc --noEmit` OK; ESLint 0 erros. Os 6 ACs foram verificados ponta a ponta com o container `video-worker` real (script no scratchpad, banco de dev; dados de teste removidos ao final).
- **Observations:**
  - **Falha transitória virava `INVALID_MEDIA` (corrigido com aprovação do Rodrigo):** com o worker real, um original ausente (404) terminava `failed/INVALID_MEDIA` numa única tentativa, porque o ffprobe sai com código ≠ 0 também em erro de HTTP ou de rede (limitação anotada no SI-03.8). Correção em duas camadas: (1) `processVideo` faz `headObject` do original antes do probe; original ausente ou S3 fora geram erro comum, retentável. (2) `MediaService.probe` (SI-03.8) não converte em `InvalidMediaError` quando o stderr contém `Server returned`, `Connection refused/timed out/reset`, `Failed to resolve hostname` ou `Network is unreachable` (`FFMPEG_TRANSIENT_INPUT_ERRORS`). Novos testes: 404 e storage inacessível não viram `InvalidMediaError` (media integration); original ausente gera erro retentável (unit e integration do processing).
  - ACs no worker real: vídeo válido → `ready` (3000 ms, 1920x1080, `h264`, `thumbnail_key`, `processed_at`) e `thumbnail.jpg` com `Content-Type: image/jpeg`; texto → `failed/INVALID_MEDIA` sem log de retry (1 tentativa); original ausente → tentativas 1/3 e 2/3 com retry (10 s, 20 s) → `failed/PROCESSING_FAILED`; reexecutar o job de um vídeo `ready` → `Skipping ... status is ready`, registro e ETag da thumbnail inalterados; o container continuou `Up` depois das falhas.
  - **Entidades no worker:** com `autoLoadEntities`, o worker só conhece entidades registradas via `forFeature`. A relação `Video → Channel → User` exigiu importar `UsersModule` (que traz `ChannelsModule`) no `VideoProcessingModule`, além dos módulos listados no plano. O `video-processing.module.spec` compila com `autoLoadEntities` e verifica a relação.
  - O teste de integração do service usa o service com colaboradores reais, mas sem o processor, para não subir um worker BullMQ no Jest. O roteamento e o handler `failed` são cobertos pelo unit test do processor.
  - Job com nome desconhecido falha com `UnrecoverableError` (sem retry) e é ignorado pelo handler `failed`. O roteamento de `reconcile-videos` fica com o SI-03.10.
  - `generateTestVideo`, `NOT_A_VIDEO` e `jpegWidth` foram para `src/test/media-fixtures.ts`, reaproveitados pelo integration spec do SI-03.8.
  - **Ambiente (follow-up):** o watch do `nest start` no bind mount do Windows não percebe mudanças de arquivo (sem inotify). O worker continuou com o código antigo até um `docker compose restart video-worker`. Vale `CHOKIDAR_USEPOLLING`/`watchOptions` ou documentar o restart.

### SI-03.10 — Reconciliação de processamento e limpeza de uploads abandonados
- **Status:** completed
- **Tests:** 24 passing (unit `video-reconciliation.service.spec` ×7, integration `video-reconciliation.service.integration-spec` ×5 com DB + MinIO + Valkey reais, mais `video-processing.processor.spec`, `video-processing.module.spec` e `worker.module.spec` ajustados); `tsc --noEmit` OK; ESLint 0 erros. ACs verificados com o `video-worker` real (dados de teste removidos).
- **Observations:**
  - ACs no worker real: depois de 2 reinícios, `getJobSchedulers()` mostra exatamente 1 scheduler `reconcile-videos` com `every: 900000`. Um `processing` de 2h sem job foi reenfileirado e terminou `ready` (3000 ms, thumbnail). O draft de 25h teve o registro removido e o multipart abortado (`ListParts` → `NoSuchUpload`); o draft de 1h ficou com o multipart aberto. O AC de "job ainda na fila não ganha um segundo" foi verificado no integration test (sem processor consumindo); com o worker ativo, o job seria consumido antes da checagem.
  - Na primeira criação o scheduler `every` dispara um job imediatamente (a reconciliação rodou na subida do worker). Nos reinícios seguintes o `upsert` mantém o `next` e não dispara de novo.
  - **Além do plano:** se `queue.getJob(videoId)` devolve um job já `completed`/`failed` (estado não vivo), ele é removido antes do `enqueue`, porque com `jobId = videoId` o `add` seria no-op. A remoção do draft filtra por `status = draft` (`DELETE ... WHERE id AND status`), para não apagar um vídeo concluído entre a busca e a remoção. Estados vivos considerados: `active`, `waiting`, `delayed`, `prioritized`, `waiting-children`.
  - Risco residual: um draft de mais de 24h concluído exatamente durante a limpeza pode ter o multipart abortado antes do `complete` (o registro é preservado, e o complete responde `UPLOAD_INCOMPLETE`). É improvável com o limite de 24h; aceito.
  - O `worker.module.spec` (SI-03.7) deixou de chamar `module.init()`: com o `OnApplicationBootstrap` deste SI, o `init` faria upsert do scheduler e consumiria jobs reais contra o banco de dev compartilhado. O `compile()` já conecta o DataSource, e a asserção continua valendo. O `video-processing.module.spec` passou a carregar `videosConfig`, e o `processor.spec` ganhou o mock do `VideoReconciliationService` e o teste de roteamento.
  - Na primeira execução combinada das 5 suítes o Jest imprimiu `Jest did not exit one second after the test run has completed`. Não se repetiu em 2 novas execuções combinadas nem com as suítes isoladas. É intermitente; provavelmente o fechamento de conexões (pg/ioredis) passa de 1 s. Vale observar no full suite.

### SI-03.11 — Endpoints GET /videos/:slug, /stream e /download
- **Status:** completed
- **Tests:** 52 passing — unit/integration 27 (`parse-slug.pipe.spec`, `videos.service.spec`, `videos.service.integration-spec`, `videos.module.spec`) + e2e 25 (`test/videos-playback.e2e-spec.ts` novo, a partir de `specs/videos-playback.plan.md`, 7 cenários = 7 ACs; `videos-initiate-upload`, `videos-upload-parts` e `videos-upload-complete` re-rodados porque o controller mudou); `tsc --noEmit` OK; ESLint 0 erros
- **Observations:**
  - `ParseSlugPipe` reutiliza `VIDEO_SLUG_PATTERN` de `slug.util.ts` (SI-03.3), em vez de duplicar o regex. Lança `BadRequestException`, que o `ValidationExceptionFilter` formata como `400 VALIDATION_ERROR`.
  - A sanitização do `Content-Disposition` (`attachmentDisposition`) remove caracteres `< 0x20`, `DEL` e `"`. É feita por código de caractere e não por regex, porque a regra `no-control-regex` do ESLint barra o regex equivalente. **Limitação (follow-up):** nomes com caracteres não-ASCII vão crus em `filename="..."`; o correto seria acrescentar `filename*=UTF-8''...` (RFC 6266/5987).
  - `created_at`/`processed_at` são serializados com `toISOString()` no service, então o contrato `string (ISO-8601)` fica explícito no DTO de resposta.
  - Os seeds do e2e usam um JPEG mínimo (SOI…EOI) para a thumbnail. O AC #1 confere que o storage serve `image/jpeg` pela URL pública assinada; a thumbnail real gerada pelo worker já foi verificada no SI-03.9.
  - Nenhum byte de vídeo passa pela API: stream e download devolvem URL assinada pelo cliente público, e `Range`/`206` é do MinIO (verificado no integration com `bytes=0-99` e no e2e com `bytes=0-1023`).

### SI-03.12 — Contrato OpenAPI exportado e requisições de exemplo
- **Status:** completed
- **Tests:** 26 passing (`openapi-export.integration-spec.ts`: 9 existentes + 17 novos cobrindo `/videos`); tsc OK; lint 0 errors
- **Observations:**
  - `openapi.json` regerado: os 8 paths `/videos/**` com exatamente os status de § API Contracts, `security: access-token` em todos e todo status ≥ 400 referenciando `ApiErrorEnvelope`. Um segundo `npm run openapi:export` não gera diff (`cmp` idêntico).
  - `api.http`: passos 10–18 encadeados via `@name` (initiate → part-urls → PUT na URL assinada com ETag capturado do header → parts → complete → detalhes → stream → download → abort).
  - **Follow-up (pré-existente, fase 02):** os DTOs de request saem com `properties: {}` no export (`RegisterDto`, `LoginDto`… e agora `InitiateUploadDto`, `PresignPartsDto`, `CompleteUploadDto`). O `openapi:export` roda via `ts-node`, sem o plugin `@nestjs/swagger` (só ativo no `nest build`), e `src/metadata.ts` é um stub vazio. O `openapi.json` versionado na fase 02 já tinha o mesmo vazio. Corrigir (gerar metadata com `PluginMetadataGenerator` ou `@ApiProperty` explícito) fica como tarefa separada.

---

## Completion report

| Deliverable | Resultado |
|---|---|
| Infra (`db`, `valkey`, `minio`, `video-worker` running; `minio-init` exit 0) | ✅ |
| Unit + integration (`npm test -- --runInBand`) | ✅ 47 suites, 312 testes |
| E2E (`npm run test:e2e`) | ⚠️ com o comando literal (paralelo): 75/77, 2 falhas em `videos-upload-complete` por concorrência entre suítes no mesmo DB; a suíte isolada passa 5/5. ✅ com `--runInBand` (exigido pelo `nestjs-project/CLAUDE.md`): 7 suites, 77 testes |
| `npx tsc --noEmit` | ✅ exit 0 |
| `npm run lint` | ✅ 0 errors (23 warnings pré-existentes) |
| `npm run build` → `dist/main.js` e `dist/worker.js` | ✅ ambos gerados |
| Upload real > 5 GiB até `ready` + `206` + download, sem pico de memória na API | ✅ manual (2026-11-28): arquivo H.264 1080p de 5,21 GiB (5.598.147.473 bytes), 84 partes de 64 MiB enviadas direto ao MinIO em 12 s; `complete` → `202`; `ready` em ~10 s (560000 ms, 1920x1080, h264, thumbnail `image/jpeg`); stream `Range` no início e no fim → `206` com `Content-Range: …/5598147473`; download com `filename*` UTF-8 para `aula de programação.mp4`. Memória do container `nestjs-api` estável em 653–657 MiB durante o envio. Feito com script fora do repositório (o `api.http` cobre o fluxo de 1 parte); dados de teste removidos. |

**Observações da verificação final:**
- O script `test:e2e` (`jest --config ./test/jest-e2e.json`) não força execução serial; o `nestjs-project/CLAUDE.md` diz que ele "já está configurado". Follow-up: incluir `--runInBand` no script (ou `maxWorkers: 1` no `jest-e2e.json`) e corrigir o comando dos Deliverables.
- Confirmado na prática o risco do `dist/` compartilhado (SI-03.7): o `npm run build` apagou o `dist/` e o `video-worker` caiu com `MODULE_NOT_FOUND`; recuperado com `docker compose restart video-worker` (log `Video worker started`).
- O aviso intermitente "Jest did not exit one second after the test run has completed" voltou a aparecer no e2e serial (todos os testes passaram).

Follow-ups agregados: ver as observações marcadas como **Follow-up** em SI-03.3, SI-03.4, SI-03.7, SI-03.8, SI-03.9, SI-03.11 e SI-03.12 acima.

