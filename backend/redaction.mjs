// Shared by the import review, local query masking, and server-side redaction.
const rules=[
  ['email',/(?<![\p{L}\p{M}\p{N}._%+@-])[\p{L}\p{M}\p{N}._%+-]{1,64}@[\p{L}\p{M}\p{N}](?:[\p{L}\p{M}\p{N}-]{0,62})(?:\.[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}-]{0,62}){0,8}\.[\p{L}]{2,63}(?![\p{L}\p{M}\p{N}_@-])/gu],
  ['email',/(?<![\p{L}\p{M}\p{N}._%+-])[\p{L}\p{M}\p{N}._%+-]{1,64}[ \t]*(?:\[at\]|\(at\))[ \t]*[\p{L}\p{N}-]{1,63}(?:[ \t]*(?:\[dot\]|\(dot\)|\.)[ \t]*[\p{L}\p{N}-]{1,63}){0,8}[ \t]*(?:\[dot\]|\(dot\)|\.)[ \t]*\p{L}{2,63}(?![\p{L}\p{N}_-])/giu],
  ['key',/("(?:api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?token|client[_-]?secret|secret[_-]?key)"[ \t]*:[ \t]*")[A-Za-z0-9._~+/=-]{12,512}(?=")/gi,true],
  ['key',/(?<![\w-])(?:api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?token|client[_-]?secret|secret[_-]?key)["']?[ \t]*[:=][ \t]*(?:"[A-Za-z0-9._~+/=-]{12,512}"|'[A-Za-z0-9._~+/=-]{12,512}'|[A-Za-z0-9._~+/=-]{12,512}(?![A-Za-z0-9_~+/=-]))/gi],
  ['key',/\b(?:sk-[a-zA-Z0-9_-]{12,}|gh[pousr]_[a-zA-Z0-9]{16,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/g],
  ['name',/(\b(?:(?:[Ff]ull|[Pp]atient|[Cc]ustomer|[Cc]ontact|[Rr]ecipient)[ _-]?[Nn]ame|[Nn]ame)["']?[ \t]*[:=][ \t]*["']?)[\p{Lu}\p{Lt}][\p{L}\p{M}'’.-]{0,39}(?:[ \t]+[\p{Lu}\p{Lt}][\p{L}\p{M}'’.-]{0,39}){1,4}(?![\p{L}\p{M}])/gu,true],
  ['address',/(?<![\p{L}\p{N}._-])\d{1,6}[A-Za-z]?[ \t]+(?:[\p{L}\p{N}][\p{L}\p{M}\p{N}'’.-]{0,30}[ \t]+){1,6}(?:street|avenue|road|lane|drive|boulevard|court|place|terrace|way|st\.?|ave\.?|rd\.?|ln\.?|dr\.?|blvd\.?|ct\.?)(?![\p{L}\p{N}_])(?:(?:,[ \t]*|[ \t]+)(?:apt\.?|unit|suite|#)[ \t]*[\p{L}\p{N}-]{1,10})?/giu],
  ['phone',/(?<![\p{L}\p{N}_+])\+(?:[1-9]\d{7,14}|[1-9]\d{0,2}(?:[ \t-]\d{2,6}){2,4})(?:[ \t]*(?:ext\.?|x|#)[ \t]*\d{1,8})?(?![\p{L}\p{N}_-]|[.]\d)/giu],
  ['phone',/(?<![\p{L}\p{N}_.+()-])(?:\+1[ \t.-]?)?(?:\(\d{3}\)[ \t]*\d{3}[ .-]?\d{4}|\d{3}([ .-])\d{3}\1\d{4})(?:[ \t]*(?:ext\.?|x|#)[ \t]*\d{1,8})?(?![\p{L}\p{N}_-]|[.]\d)/giu],
  ['phone',/(\b(?:phone|mobile|tel(?:ephone)?|fax)["']?[ \t]*[:=][ \t]*["']?)\d{7,15}(?:[ \t]*(?:ext\.?|x|#)[ \t]*\d{1,8})?(?![\p{L}\p{N}_-]|[.]\d)/giu,true],
  ['phone',/(?<![\p{L}\p{N}_.+()-])\d{3}-\d{4}(?:[ \t]*(?:ext\.?|x|#)[ \t]*\d{1,8})?(?![\p{L}\p{N}_-]|[.]\d)/giu]
];

export function redact(text){
  const counts={email:0,key:0,phone:0,name:0,address:0};
  for(const [kind,pattern,keepLabel] of rules){
    const replacement=`[${kind.toUpperCase()} REDACTED]`;
    text=text.replace(pattern,(_match,label)=>{
      counts[kind]++;
      return keepLabel?label+replacement:replacement;
    });
  }
  return {text,counts};
}
