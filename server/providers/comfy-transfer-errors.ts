// Error.message is often non-enumerable. A serialized Node error can
// therefore have only a code, either on the error or on its cause.
export function isTransferCode(value: unknown) {
  if (typeof value !== 'string') return false;
  const code = value.trim();
  return /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EPIPE|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ECONNABORTED|ABORT_ERR|ERR_CANCELED)$/i.test(code)
    || /^(?:UND_ERR_[A-Z0-9_]+|ERR_STREAM_PREMATURE_CLOSE|ERR_HTTP_CONTENT_LENGTH_MISMATCH)$/i.test(code);
}

// A workflow can export its own code as metadata. For filesystem errors,
// look for the operation or path that Node serializes alongside the code.
const fileErrorCodes = new Set([
  'ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOTDIR', 'EIO', 'EBADF', 'ENOSPC', 'EROFS', 'ELOOP',
  'EMFILE', 'ENFILE', 'ENAMETOOLONG', 'EBUSY', 'EINVAL', 'EFBIG', 'EDQUOT', 'ECANCELED', 'ESTALE',
]);

export function isSerializedTransferFailure(error: { name?: unknown; code?: unknown; message?: unknown; syscall?: unknown; path?: unknown } | null | undefined) {
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError' || error?.name === 'CanceledError') return true;
  if (isTransferCode(error?.code)) return true;
  // Axios can retain HTTP 200 when the stream closes after the headers.
  if (error?.code === 'ERR_BAD_RESPONSE' && typeof error.message === 'string' && error.message.trim()) return true;
  if (typeof error?.code !== 'string' || !fileErrorCodes.has(error.code)) return false;
  return typeof error.path === 'string' || typeof error.syscall === 'string';
}

// Normalize diagnostic arguments before splitting on a colon. A quoted
// filename, Windows drive, URL or HTTP status can contain one. Keep the
// rest of the line so a prompt describing an error still counts as prose.
function isDownloadFailure(line: string) {
  const label = line.toLowerCase().replace(/\s+/g, ' ').replace(/[.!?]+["']?$/, '')
    .replace(/^(?:error )?(?:(?:http )?[45]\d\d )?/, '')
    // A status suffix can include a reason or URL. Only remove a trailing
    // group, so "Failed to download video (HTTP 404) on a sign" stays prose.
    .replace(/ (?:\(|\[)(?:http(?:\/[\d.]+)? )?(?:(?:error|status(?: code)?)(?:[:=] ?| ))?[45]\d\d\b[^()[\]]*[)\]]$/, '')
    // Unquoted local paths may contain spaces. Keep the failure verb after the path.
    .replace(/^([^:"'\\/]* )(?:[a-z]:)?[\\/][^"']+?\.(?:mp4|webm|mkv|mov|avi|gif)(?= |$)/, '$1<path>')
    .replace(/"[^"]+"|'[^']+'|(?:https?:\/\/|[a-z]:[\\/]|\/)\S+/g, '<path>')
    .replace(/\b(?:from |at )?url:?\s+<path>/g, '<path>')
    .replace(/(?:^| )\S+\.(?:mp4|webm|mkv|mov|avi|gif)(?= |$)/g, ' <path>')
    .split(/:| [-\u2013\u2014] /, 1)[0].trim();
  const subject = label
    .replace(/^(?:(?:failed|unable) to|could not|cannot|can't) (?:download|retrieve|fetch|read|open|load|find|locate) /, '')
    .replace(/ (?:(?:is |was |could )?not (?:be )?found|(?:does not|doesn't) exist|(?:is )?(?:missing|unavailable)|download failed)$/, '');
  if (subject === label) return /^(?:file |video )?download (?:failed|failure|error)(?: (?:for |from )?<path>)?$/.test(label);
  const resource = subject.replace(/^(?:(?:the|a) )?(?:(?:requested|generated|source|output) )?/, '')
    .replace(/ (?:from |at |for )?<path>$/, '');
  return /^(?:(?:video |image |media )?file|video|image|clip|frame|media|output|resource|url|<path>)$/.test(resource);
}

// Details that only indicate a failure when attached to an HTTP error.
// Keep the match narrow so titles like "Missing the last train" remain prose.
export function isHttpErrorDetail(detail: string) {
  return /^(?:missing(?: (?:file|clip|output|video|resource))?|expired|unavailable|denied)$/i.test(detail)
    || /^(?:retry[- ]after\b|request[- ]id[:=]|https?:\/\/|\/)/i.test(detail);
}

// A named prompt and a failed clip can have identical headers. Skipping a
// download renumbers later clips. Only recognize complete scene captions.
// Anything ambiguous falls through to the usual HTTP reason-phrase check.
const sceneCaptions = [
  /^(?:a|an|the) (?:(?:short|silent|animated|documentary|feature) )?(?:film|movie|portrait|scene)$/,
  /^(?:a|an|the) \p{L}+ (?:explorer|travell?er|hero|stranger|soldier|artist)$/u,
  /^(?:a|an|the) (?:\p{L}+ )?(?:station|city|village|street|forest|beach|harbou?r) at (?:dawn|dusk|sunrise|sunset|night|midnight)$/u,
  /^"[\p{L} ]+" on (?:a|the) (?:poster|sign|billboard|screen)$/u,
];

export function isScenePrompt(text: string) {
  const title = /^(?:Conflict|Gone):[ \t]+(\S.*)$/i.exec(text);
  if (!title) return false;
  const caption = title[1].toLowerCase().replace(/ +/g, ' ').replace(/[.!?]$/, '');
  if (sceneCaptions.some(pattern => pattern.test(caption))) return true;
  const group = /^(?:two|three|four|several) (?:soldiers|friends|rivals|strangers|people|children|travell?ers) (.+)$/.exec(caption);
  return !!group && /^(?:face|watch|follow|approach|meet|chase) (?:each other|one another|(?:a|an|the) \p{L}+)$/u.test(group[1]);
}

// HTTP clients can include a URL in the diagnostic. Check the structured
// prefix before splitting on colons, then match short transport errors in full.
export function isTransferFailure(line: string) {
  if (isDownloadFailure(line)) return true;
  const message = line.replace(/^(?:typeerror|fetcherror|error|httpstatuserror|clientresponseerror|axioserror|cancelederror|socketerror):\s*/i, '');
  if (/^(?:request |response )?stream (?:has been |was )?aborted$/i.test(message)) return true;
  if (/^(?:AxiosError|CanceledError):\s*cancell?ed$/i.test(line)) return true;
  if (/^(?:timeout of \d+ms|maxContentLength size of \d+) exceeded$/i.test(message)) return true;
  if (/^request failed with status code [45]\d\d$/i.test(message)) return true;
  // Node can serialize just the DOMException message, with no name or code.
  // Match the complete line so a prompt can still quote it in a sentence.
  const reason = message.replace(/^(?:AbortError|TimeoutError)(?: \[ABORT_ERR\])?:\s*/i, '');
  if (/^(?:this|the) (?:read |write )?operation (?:was aborted(?: due to timeout)?|was cancell?ed|timed out)$/i.test(reason)) return true;
  if (/^the system cannot find the (?:file|path) specified$/i.test(reason)) return true;
  if (/^(?:AbortError|TimeoutError)$/i.test(message)) return true;
  if (/^(?:client|server) error\s+(['"])[45]\d\d\b.*\1\s+for url\b/i.test(message)) return true;
  if (/^[45]\d\d,\s*message\s*=.*,\s*url\s*=/i.test(message)) return true;
  // Node includes the remote endpoint and sometimes the local bind address.
  // Match one endpoint before splitting on colons so IPv6 survives and
  // prompts such as "connect ECONNREFUSED on a monitor" remain ordinary text.
  const detail = message.replace(/^(?:error )?(?:(?:http )?[45]\d\d )?/i, '');
  const network = detail.replace(/^(?:read|write|connect|getaddrinfo) /i, '');
  const code = network.split(/[ :]/, 1)[0];
  if (isTransferCode(code)) {
    const suffix = network.slice(code.length);
    if (!suffix || suffix.startsWith(':') || /^ [\w.:%[\]-]+(?: - Local \([^)]+\))?$/i.test(suffix)) return true;
  }
  // urllib3 can wrap IncompleteRead in a tuple. HTTP clients can also
  // return a short body diagnostic without an HTTP error status.
  if (/^(?:\(['"])?(?:connection broken:\s*)?IncompleteRead\(\d+ bytes read\b/i.test(detail)) return true;
  if (/^peer closed connection without sending complete message body\b/i.test(detail)) return true;
  const heading = detail.split(':', 1)[0].trim();
  if (/^(?:terminated|ResponseContentLengthMismatchError|response (?:body |content[- ])?length mismatch)$/i.test(heading)) return true;
  if (/^response body length does not match content[- ]length header$/i.test(heading)) return true;
  if (/^(?:socket hang up|socket closed unexpectedly|other side closed|premature close|unexpected eof|aborted)$/i.test(heading)) return true;
  if (/^(?:incomplete (?:response(?: body)?|chunked read|read|download|transfer)|response (?:ended prematurely|incomplete)|connection broken)$/i.test(heading)) return true;
  const transfer = /^(?:connection|request|fetch|download|transfer|network|socket) (?:was )?(.+)$/i.exec(heading);
  return !!transfer && /^(?:failed|failure|error|refused|reset(?: by peer)?|closed|aborted|cancell?ed|timed out|timeout|interrupted)$/i.test(transfer[1]);
}
