const SENSITIVE_FIELD_REGEX = /\b(mobile|phone|contact|whatsapp|email|bank|account|aadhaa?r|adhar|pan|ifsc|uan|epfo|esic?|pf|dob|birth|address|passport|voter|licen[cs]e|salary|ctc|amount)\b/i;

export const isSensitiveField = (label: string): boolean => {
  return SENSITIVE_FIELD_REGEX.test(label || '');
};
