# Criptografia de ponta a ponta no modo WebSocket (fork mfsirilo)

No PairDrop original, quando dois aparelhos não conseguem conexão direta (WebRTC),
o servidor repassa os arquivos pelo WebSocket (`WS_FALLBACK=true`) **em texto claro**:
conteúdo, nomes de arquivo, miniaturas e mensagens passam legíveis pelo servidor.

Neste fork, esse caminho é cifrado de ponta a ponta. O servidor só repassa dados embaralhados.

## Como funciona

1. Cada aparelho gera um par de chaves ECDH P-256 no navegador (Web Crypto).
2. As chaves públicas vão dentro das mensagens `signal` que já existiam.
3. Os dois lados calculam o mesmo segredo e derivam, com HKDF-SHA-256:
   - uma chave AES-256-GCM para cada sentido da conversa;
   - o **código de conexão** de 16 dígitos mostrado na interface.
4. Toda mensagem (JSON ou pedaço de arquivo) vai como `{"type": "ws-e2e", "data": "..."}`.
   O IV do AES-GCM é um contador por sentido: mensagem alterada, repetida, fora de ordem
   ou devolvida ao remetente é rejeitada.
5. O servidor passa a repassar **somente** `ws-e2e`; os tipos em texto claro do original
   não são mais repassados.

O caminho direto (WebRTC) não mudou: ele já é cifrado de ponta a ponta pelo próprio WebRTC (DTLS).

## Verificação

O servidor não consegue ler, mas em tese poderia trocar as chaves públicas no meio do caminho.
Para conferir, compare o **código de conexão** nos dois aparelhos (aparece ao passar o mouse
sobre o nome do aparelho na janela de transferência). Se for igual, ninguém está no meio.

## Requisitos e compatibilidade

- Precisa de HTTPS (ou `localhost`): a Web Crypto só existe em contexto seguro.
- Não conversa com clientes do PairDrop original pelo modo WebSocket (o modo direto continua compatível).

## Testes

```
npm test
```

Para forçar o modo WebSocket num navegador (diagnóstico), no console:

```
localStorage.setItem('pairdrop_force_ws_fallback', 'true'); location.reload();
```

e para voltar ao normal:

```
localStorage.removeItem('pairdrop_force_ws_fallback'); location.reload();
```
