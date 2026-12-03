import { parseMilleniumSince, parseRvList } from '@/supabase/functions/_shared/millenium'

const required = [
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
] as const

const serverOnly = [
  'SUPABASE_SERVICE_ROLE_KEY',
  'NEXT_PUBLIC_APP_URL',
] as const

function validateEnv() {
  const missing: string[] = []

  for (const key of required) {
    if (!process.env[key]) missing.push(key)
  }

  if (typeof window === 'undefined') {
    for (const key of serverOnly) {
      if (!process.env[key]) missing.push(key)
    }
  }

  if (missing.length > 0) {
    const msg =
      `[Logvale] Variáveis de ambiente obrigatórias não configuradas:\n` +
      missing.map((v) => `  - ${v}`).join('\n') +
      `\n\nCopie .env.example para .env.local e preencha os valores.`

    if (process.env.NODE_ENV === 'production') {
      throw new Error(msg)
    } else {
      console.warn(`\n⚠️  ${msg}\n`)
    }
  }
}

validateEnv()

/**
 * Normaliza a private key da service account vinda de env/secret. Cobre os dois
 * erros mais comuns ao colar o valor na Vercel/Supabase:
 *   1. aspas envolventes acidentais ("-----BEGIN...-----END...\n");
 *   2. quebras de linha escritas como `\n` literais.
 * Sem isso, uma chave com aspas faz o `crypto.sign()` falhar e o Nodemailer
 * mascara o erro como "Can't generate token. Check your auth options".
 */
function normalizePrivateKey(raw?: string): string | undefined {
  if (!raw) return undefined
  let key = raw.trim()
  if (
    (key.startsWith('"') && key.endsWith('"')) ||
    (key.startsWith("'") && key.endsWith("'"))
  ) {
    key = key.slice(1, -1)
  }
  return key.replace(/\\n/g, '\n')
}

export const env = {
  supabaseUrl:            process.env.NEXT_PUBLIC_SUPABASE_URL!,
  supabaseAnonKey:        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
  supabaseServiceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY!,
  appUrl:                 process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000',
  // NFEio — consulta de NF-e por chave de acesso. NFEIO_ACCESS_KEY é a API Key da empresa,
  // enviada no header `Authorization`. Ausente => integração desligada (XML/PDF ficam pendentes).
  nfeioApiKey:  process.env.NFEIO_ACCESS_KEY,
  nfeioBaseUrl: process.env.NFEIO_BASE_URL ?? 'https://nfe.api.nfe.io',
  nfeioEnabled: Boolean(process.env.NFEIO_ACCESS_KEY),
  // E-mail transacional via SMTP (Google Workspace) com OAuth2 / Service Account.
  // A service account "impersona" a caixa em gmailOAuthUser via Domain-Wide Delegation,
  // então não há senha/App Password (incompatível com Workspace sem verificação em 2 etapas).
  smtpHost:    process.env.SMTP_HOST,
  smtpPort:    process.env.SMTP_PORT ? Number(process.env.SMTP_PORT) : 465,
  // Alternativa à service account: login SMTP com usuário + senha de app (ex.: uma
  // conta @gmail.com pessoal, que a Domain-Wide Delegation NÃO alcança). Quando os
  // dois estão definidos, têm prioridade sobre o OAuth2. A senha de app do Google
  // é exibida com espaços ("abcd efgh ijkl mnop"); removemos para tolerar a colagem.
  smtpUser:    process.env.SMTP_USER?.trim() || undefined,
  smtpPass:    process.env.SMTP_PASS?.replace(/\s+/g, '') || undefined,
  // Caixa impersonada (default: o próprio MAIL_FROM, se definido).
  gmailOAuthUser:   process.env.GMAIL_OAUTH_USER ?? process.env.SMTP_USER ?? process.env.MAIL_FROM,
  // client_id (Unique ID numérico) da service account = serviceClient do Nodemailer.
  googleSaClientId: process.env.GOOGLE_SA_CLIENT_ID,
  // private_key da service account; tolera `\n` literais e aspas envolventes
  // (erros comuns ao colar o valor na Vercel/secrets). Ver normalizePrivateKey.
  googleSaPrivateKey: normalizePrivateKey(process.env.GOOGLE_SA_PRIVATE_KEY),
  mailFrom:    process.env.MAIL_FROM ?? process.env.RESEND_FROM_EMAIL ?? 'notificacoes@logvale.com.br',
  // Decisão "Reenvio" — liberada só para estes depositantes (CNPJs separados por
  // vírgula; hoje só a Blackskull). Vazio => o botão não aparece para ninguém.
  reshipDepositorCnpjs: (process.env.RESHIP_DEPOSITOR_CNPJS ?? '')
    .split(',')
    .map((c) => c.replace(/\D/g, ''))
    .filter((c) => c.length === 14),
  // Millenium (ERP Forever Liss) — NF de devolução automática. O app só precisa do
  // CNPJ do depositante e da data de corte para calcular a elegibilidade (modal de
  // decisão sem anexo) com a MESMA regra da Edge Function millenium-return-invoice,
  // que busca o XML via relay de IP fixo. Qualquer um ausente => tudo segue no
  // fluxo manual. Ver docs/MILLENIUM.md.
  milleniumDepositorCnpj: (process.env.MILLENIUM_DEPOSITOR_CNPJ ?? '').replace(/\D/g, '') || undefined,
  milleniumSince: parseMilleniumSince(process.env.MILLENIUM_SINCE) ?? undefined,
  // Piloto: só estas RVs (o mesmo valor do secret da Edge Function). Vazio = todas.
  milleniumOnlyRvs: parseRvList(process.env.MILLENIUM_ONLY_RVS),
  milleniumEnabled: Boolean(
    (process.env.MILLENIUM_DEPOSITOR_CNPJ ?? '').replace(/\D/g, '') &&
    parseMilleniumSince(process.env.MILLENIUM_SINCE),
  ),
  mailEnabled: Boolean(
    process.env.SMTP_HOST && (
      // senha de app (SMTP_USER + SMTP_PASS) …
      (process.env.SMTP_USER?.trim() && process.env.SMTP_PASS?.trim()) ||
      // … ou service account (OAuth2 / Domain-Wide Delegation)
      ((process.env.GMAIL_OAUTH_USER ?? process.env.SMTP_USER ?? process.env.MAIL_FROM) &&
        process.env.GOOGLE_SA_CLIENT_ID &&
        process.env.GOOGLE_SA_PRIVATE_KEY)
    ),
  ),
} as const
