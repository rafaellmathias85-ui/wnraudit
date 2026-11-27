// Chaves do rate limit das rotas públicas de rastreio da simulação (Fase 1).
// Separado de app.ts para poder testar sem subir o Express nem tocar no banco.

/** Rotas públicas de rastreio: pixel/clique, estilo da captura e página de treinamento. */
export const ROTAS_RASTREIO_PUBLICO = /^\/api\/phishing\/(track|capture-info|training)\b/;

/**
 * Extrai o token (UUID) do caminho de uma rota de rastreio, para usar como chave
 * do limite por pessoa (e não por IP do escritório). Retorna null se não houver
 * token no caminho (ex.: token malformado) — o chamador usa uma chave fixa.
 */
export function tokenDoCaminho(path: string): string | null {
  const m = path.match(/\/(?:track|capture-info|training)\/([0-9a-fA-F-]{36})\b/);
  return m ? m[1]!.toLowerCase() : null;
}
