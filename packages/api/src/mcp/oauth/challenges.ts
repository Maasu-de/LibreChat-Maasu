const AUTH_PARAM = /^([!#$%&'*+.^_`|~\w-]+)[ \t]*=[ \t]*(.*)$/;
const CHALLENGE = /^([!#$%&'*+.^_`|~\w-]+)(?:[ \t]+(.*))?$/;

/** Read Bearer auth-params without treating quoted commas or other schemes as Bearer errors. */
export function hasInvalidBearerChallenge(header: string): boolean {
  const fields = header.match(/(?:[^",]|"(?:[^"\\]|\\.)*")+|,/g);
  if (fields?.join('') !== header) return false;

  let bearer = false;
  for (const field of fields) {
    const member = field.trim();
    if (!member || member === ',') continue;

    let param = AUTH_PARAM.exec(member);
    if (!param) {
      const challenge = CHALLENGE.exec(member);
      bearer = challenge?.[1].toLowerCase() === 'bearer';
      param = bearer && challenge?.[2] ? AUTH_PARAM.exec(challenge[2]) : null;
    }
    if (bearer && param?.[1].toLowerCase() === 'error') {
      const value = param[2];
      if (value === 'invalid_token') return true;
      if (value.startsWith('"') && value.endsWith('"')) {
        if (value.slice(1, -1).replace(/\\(.)/g, '$1') === 'invalid_token') return true;
      }
    }
  }
  return false;
}
