# Guia de Resiliência, Contingência de Dados e CDN — Komexa

Este documento descreve a arquitetura de resiliência e armazenamento em nuvem de mídias implementada na plataforma Komexa para garantir a entrega de 100% das mensagens recebidas/enviadas e a otimização de banda de rede de mídias do WhatsApp.

---

## 1. Visão Geral da Arquitetura Premium

O sistema emprega uma abordagem de contingência estruturada em três camadas:

```
[ Meta API ] ──> [ Cloudflare Worker / Borda ] ──> [ Nginx Proxy ] ──> [ Komexa.WhatsAppApi ] ──> [ RabbitMQ ] ──> [ CustomerService.Api ]
```

1. **Camada de Borda (Cloudflare Worker)**: Intercepta e filtra as conexões na nuvem.
2. **Buffer Estruturado (D1 SQL)**: Se o seu servidor sofrer uma queda elétrica ou ficar inacessível, a Cloudflare retém as mensagens em um banco de dados SQL descentralizado (**Cloudflare D1**) na borda.
3. **Escudo de Banda e Armazenamento (R2 Bucket + CDN)**: Os arquivos de mídias do WhatsApp são armazenados na nuvem da Cloudflare (**R2 Bucket**) e servidos em cache pela CDN global usando um subdomínio customizado (Ex: `https://cdn.seudominio.com.br`).

---

## 2. Configurando o Cloudflare Worker de Contingência

Caso o cliente utilize a Cloudflare para gerenciamento de DNS com Proxy (nuvem laranja) ativado, o deploy automatizado é realizado via **Deploy de 1 Clique**:

### Passo 1: O Deploy Rápido
1. Acesse o manual do painel Komexa e clique no botão:
   🔗 `https://deploy.workers.cloudflare.com/?url=https://github.com/komexa/komexa-whatsapp-buffer`
2. Faça login na conta Cloudflare corporativa do cliente.
3. A Cloudflare solicitará as seguintes variáveis:
   * **`BACKEND_API_URL`**: A URL/IP pública do seu servidor Komexa (ex: `https://api.seudominio.com.br`).
   * **`CDN_SUBDOMAIN`**: O subdomínio configurado para servir arquivos estáticos de imagem/áudio (ex: `https://cdn.seudominio.com.br`).

### Passo 2: Banco de Dados D1 SQL
A própria Cloudflare criará de forma integrada o banco SQL D1 e executará o script de migrations contido no repositório (`d1-schema.sql`) para provisionar a tabela `buffered_webhooks`.

### Passo 3: Criar o Bucket R2
1. Vá em **R2** -> **Create Bucket**.
2. Nomeie o bucket como `komexa-media` e associe o seu subdomínio customizado (`cdn.seudominio.com.br`) na aba **Settings** do bucket do R2 no painel da Cloudflare.
3. Vincule o bucket criado ao Worker adicionando o binding no arquivo de configuração do Worker.

---

## 3. Fluxo de Contingência Interna da API (Nativo)

Se o cliente **não utilizar a Cloudflare**, o sistema atua da seguinte forma:

### Validação de Integridade do Banco e do Broker
O endpoint de webhook da Meta (`/api/meta/webhook`) faz testes de pulso nas conexões necessárias antes de responder HTTP `200 OK` ao Facebook:
* Se o broker do **RabbitMQ** ou o banco **PostgreSQL** estiverem inacessíveis, o endpoint retorna HTTP `503 Service Unavailable`.
* Isso previne que a API receba a mensagem e não consiga salvá-la, forçando o Facebook a retê-la na fila da Meta e tentar entregar novamente nos próximos ciclos periódicos de retry de 24 horas.
