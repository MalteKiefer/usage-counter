import { DOMParser, onWarningStopParsing } from '@xmldom/xmldom';

// Reject partial documents and keep parser diagnostics out of provider errors and logs.
export function xmlRoot(xml) {
  try {
    return new DOMParser({ onError: onWarningStopParsing }).parseFromString(xml, 'application/xml').documentElement;
  } catch {
    return null;
  }
}
