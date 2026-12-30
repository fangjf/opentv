// FFprobe's codec descriptions and profiles can contain spaces, slashes and
// parentheses. Recognize complete labels rather than arbitrary diagnostic text.
const codecDescriptions = new Set([
  'H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10', 'H.265 / HEVC (High Efficiency Video Coding)',
  'H.266 / VVC (Versatile Video Coding)', 'MPEG-4 part 2', 'MPEG-1 video', 'MPEG-2 video',
  'Alliance for Open Media AV1', 'On2 VP8', 'Google VP9', 'Apple ProRes (iCodec Pro)', 'VC3/DNxHD',
  'Motion JPEG', 'FFmpeg video codec #1', 'raw video', 'Theora', 'WebP', 'CompuServe GIF (Graphics Interchange Format)',
  'AAC (Advanced Audio Coding)', 'Opus (Opus Interactive Audio Codec)', 'Vorbis', 'MP3 (MPEG audio layer 3)',
  'ALAC (Apple Lossless Audio Codec)', 'FLAC (Free Lossless Audio Codec)', 'ATSC A/52A (AC-3)', 'ATSC A/52B (AC-3, E-AC-3)',
]);

const colorSpaces = new Set([
  'unknown', 'gbr', 'rgb', 'bt709', 'fcc', 'bt470bg', 'smpte170m', 'smpte240m', 'ycgco',
  'bt2020nc', 'bt2020c', 'smpte2085', 'chroma-derived-nc', 'chroma-derived-c', 'ictcp',
]);
const colorTransfers = new Set([
  'unknown', 'bt709', 'gamma22', 'gamma28', 'smpte170m', 'smpte240m', 'linear', 'log100', 'log316',
  'iec61966-2-4', 'bt1361e', 'iec61966-2-1', 'bt2020-10', 'bt2020-12', 'smpte2084', 'smpte428', 'arib-std-b67',
]);
const colorPrimaries = new Set([
  'unknown', 'bt709', 'bt470m', 'bt470bg', 'smpte170m', 'smpte240m', 'film', 'bt2020',
  'smpte428', 'smpte431', 'smpte432', 'jedec-p22', 'ebu3213',
]);

const channelLayouts = new Set(`
  unknown mono stereo 2.1 3.0 3.0(back) 4.0 quad quad(side) 3.1 5.0 5.0(side) 4.1 5.1 5.1(side)
  6.0 6.0(front) 3.1.2 hexagonal 6.1 6.1(back) 6.1(front) 7.0 7.0(front) 7.1 7.1(wide)
  7.1(wide-side) 5.1.2 octagonal cube 5.1.4 7.1.2 7.1.4 hexadecagonal downmix 22.2
`.trim().split(/\s+/));

export function isStreamCount(name: string) {
  return name === 'nb_frames' || name === 'nb_read_frames' || name === 'nb_read_packets';
}

// FFprobe writes counts as decimal strings in JSON. Reject malformed counts
// instead of letting them pass as ordinary metadata text.
export function isJsonStreamNumber(name: string, value: unknown) {
  if (typeof value !== 'number' && typeof value !== 'string') return;
  const numeric = isStreamNumber(name, value);
  return isStreamCount(name) ? numeric ?? value === 'N/A' : numeric;
}

// A frame count of 500 is not an HTTP status. Only interpret numeric exports
// here so that N/A and formatted durations still reach their own validators.
export function isStreamNumber(name: string, value: string | number): boolean | undefined {
  if (typeof value === 'string' && !/^[+-]?[\d.][\d.eE+-]*$/.test(value)) return;
  const finite = Number.isFinite(Number(value));
  const count = () => typeof value === 'number' ? value >= 0 && Number.isInteger(value) : finite && /^\d+$/.test(value);
  if (isStreamCount(name)) return count();
  // JSON numbers can use exponents. FFprobe's plain writer emits decimal text.
  switch (name) {
    case 'start_pts': return typeof value === 'number' ? Number.isInteger(value) : finite && /^-?\d+$/.test(value);
    case 'start_time': return finite && (typeof value === 'number' || /^-?\d+(?:\.\d+)?$/.test(value));
    case 'duration': return finite && (typeof value === 'number' ? value >= 0 : /^\d+(?:\.\d+)?$/.test(value));
    case 'duration_ts': case 'bit_rate': case 'max_bit_rate': case 'bits_per_raw_sample':
    case 'sample_rate': case 'channels': case 'bits_per_sample':
      return count();
  }
}

export function isStreamField(name: string, value: string) {
  if (isStreamCount(name)) return value === 'N/A';
  switch (name) {
    case 'sample_fmt': return /^(?:u8|s16|s32|s64|flt|dbl)p?$/.test(value);
    case 'channel_layout': return channelLayouts.has(value);
    case 'codec_long_name':
      return codecDescriptions.has(value) || /^PCM (?:un)?signed (?:8|16|24|32|64)-bit (?:little|big)-endian$/.test(value);
    case 'profile':
      return /^(?:Constrained Baseline|Baseline|Main(?: 10| Still Picture)?|Extended|High(?: 10| 4:2:2| 4:4:4(?: Predictive)?)?(?: Intra)?)$/.test(value)
        || /^(?:Simple Profile|Advanced Simple Profile|Profile [0-3]|Professional|LC|HE-AAC(?:v2)?|Proxy|LT|Standard|HQ|4444(?: XQ)?|unknown)$/.test(value);
    case 'codec_type': return /^(?:video|audio|subtitle|data|attachment|unknown)$/.test(value);
    case 'codec_tag_string':
      // Non-printable FourCC bytes are written as decimal values in brackets.
      return /^(?:[\w. -]|\[(?:\d{1,2}|1\d\d|2[0-4]\d|25[0-5])\]){4}$/.test(value);
    case 'codec_tag': return /^0x[\da-f]{4,8}$/i.test(value);
    case 'color_range': return /^(?:unknown|tv|pc)$/.test(value);
    case 'color_space': return colorSpaces.has(value);
    case 'color_transfer': return colorTransfers.has(value);
    case 'color_primaries': return colorPrimaries.has(value);
    case 'chroma_location': return /^(?:left|center|topleft|top|bottomleft|bottom|unspecified)$/.test(value);
    case 'field_order': return /^(?:progressive|tt|bb|tb|bt|unknown)$/.test(value);
    case 'id': return value === 'N/A' || /^0x[\da-f]{1,8}$/i.test(value);
    // The default writer uses N/A when stream timing or counts are unavailable.
    case 'start_pts': case 'start_time': case 'duration_ts': case 'duration':
    case 'bit_rate': case 'max_bit_rate': case 'bits_per_raw_sample':
      return value === 'N/A';
    case 'time_base': return /^[1-9]\d*\/[1-9]\d*$/.test(value);
    default: return false;
  }
}
