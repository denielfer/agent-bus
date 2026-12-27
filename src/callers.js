// Quem pediu um run casa com allowed_callers? A mesma regra vale no hub e na máquina do worker.

/** Sufixo aleatório `-[a-z][a-z0-9]{3}`: começa com letra para nunca casar com `-run-<número>`. */
export const RANDOM_SUFFIX_RE = /-[a-z][a-z0-9]{3}$/;

/** Nome sem o sufixo aleatório nem o prefixo local. */
export const bareName = (name, localPrefix) => {
  const base = name.replace(RANDOM_SUFFIX_RE, '');
  return localPrefix && base.startsWith(`${localPrefix}-`) ? base.slice(localPrefix.length + 1) : base;
};

/** O nome/provider declarado bate com a lista (nomes exatos, base sem o sufixo aleatório nem o prefixo local, ou "@provedor")? */
export const matchesCaller = (list, name, provider, localPrefix) => {
  const base = name.replace(RANDOM_SUFFIX_RE, '');
  const bare = bareName(name, localPrefix);
  return list.some((c) => (c.startsWith('@') ? c.slice(1) === provider : c === name || c === base || c === bare));
};
