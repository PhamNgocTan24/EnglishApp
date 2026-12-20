const IRREGULAR_LEMMAS: Record<string, string> = {
  was: 'be',
  were: 'be',
  been: 'be',
  am: 'be',
  is: 'be',
  are: 'be',
  had: 'have',
  has: 'have',
  did: 'do',
  done: 'do',
  does: 'do',
  went: 'go',
  gone: 'go',
  goes: 'go',
  saw: 'see',
  seen: 'see',
  took: 'take',
  taken: 'take',
  made: 'make',
  gave: 'give',
  given: 'give',
  got: 'get',
  gotten: 'get',
  knew: 'know',
  known: 'know',
  thought: 'think',
  brought: 'bring',
  caught: 'catch',
  taught: 'teach',
  bought: 'buy',
  built: 'build',
  sent: 'send',
  spent: 'spend',
  kept: 'keep',
  left: 'leave',
  felt: 'feel',
  met: 'meet',
  paid: 'pay',
  said: 'say',
  told: 'tell',
  found: 'find',
  heard: 'hear',
  held: 'hold',
  stood: 'stand',
  understood: 'understand',
  began: 'begin',
  begun: 'begin',
  spoke: 'speak',
  spoken: 'speak',
  wrote: 'write',
  written: 'write',
  chose: 'choose',
  chosen: 'choose',
  drove: 'drive',
  driven: 'drive',
  broke: 'break',
  broken: 'break',
  ran: 'run',
  came: 'come',
  became: 'become',
  better: 'good',
  best: 'good',
  worse: 'bad',
  worst: 'bad',
  children: 'child',
  people: 'person',
  men: 'man',
  women: 'woman',
  feet: 'foot',
  teeth: 'tooth',
  mice: 'mouse',
};

/**
 * Generates ordered dictionary lookup candidates from an inflected English subtitle token
 * (e.g. "collaborated" -> ["collaborated", "collaborate", "collaborat"],
 *  "deadlines" -> ["deadlines", "deadline"], "studying" -> ["studying", "study"]).
 */
export function getLemmaCandidates(rawWord: string): string[] {
  const clean = rawWord
    .trim()
    .toLowerCase()
    .replace(/^[^a-z]+|[^a-z]+$/g, '');
  if (!clean) return [];

  const candidates: string[] = [clean];
  const push = (w: string) => {
    if (w.length >= 2 && !candidates.includes(w)) {
      candidates.push(w);
    }
  };

  if (IRREGULAR_LEMMAS[clean]) {
    push(IRREGULAR_LEMMAS[clean]);
  }

  // -ies -> -y (companies -> company, applies -> apply)
  if (clean.endsWith('ies') && clean.length > 4) {
    push(`${clean.slice(0, -3)}y`);
  }
  // -ied -> -y (applied -> apply, studied -> study)
  if (clean.endsWith('ied') && clean.length > 4) {
    push(`${clean.slice(0, -3)}y`);
  }
  // -ves -> -f / -fe (knives -> knife, leaves -> leaf)
  if (clean.endsWith('ves') && clean.length > 4) {
    push(`${clean.slice(0, -3)}fe`);
    push(`${clean.slice(0, -3)}f`);
  }
  // -ing (prioritizing -> prioritize, running -> run, working -> work)
  if (clean.endsWith('ing') && clean.length > 5) {
    const stem = clean.slice(0, -3);
    push(`${stem}e`);
    push(stem);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      push(stem.slice(0, -1));
    }
  }
  // -ed (collaborated -> collaborate, stopped -> stop, worked -> work)
  if (clean.endsWith('ed') && clean.length > 4) {
    const stem = clean.slice(0, -2);
    push(`${stem}e`);
    push(stem);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      push(stem.slice(0, -1));
    }
  }
  // -es (watches -> watch, deadlines -> deadline)
  if (clean.endsWith('es') && clean.length > 3) {
    push(clean.slice(0, -1)); // deadlines -> deadline
    push(clean.slice(0, -2)); // watches -> watch
  } else if (clean.endsWith('s') && !clean.endsWith('ss') && clean.length > 3) {
    push(clean.slice(0, -1));
  }
  // -er / -est comparatives
  if (clean.endsWith('ier') && clean.length > 4) {
    push(`${clean.slice(0, -3)}y`);
  } else if (clean.endsWith('er') && clean.length > 4) {
    push(clean.slice(0, -2));
    push(`${clean.slice(0, -2)}e`);
  }
  if (clean.endsWith('iest') && clean.length > 5) {
    push(`${clean.slice(0, -4)}y`);
  } else if (clean.endsWith('est') && clean.length > 5) {
    push(clean.slice(0, -3));
    push(`${clean.slice(0, -3)}e`);
  }

  return candidates.slice(0, 5);
}

/**
 * Rule-based Vietnamese pronunciation tip generator tailored to common L1 Vietnamese pitfalls
 * (dropped final consonants, -ed/-s endings, /θ/ /ð/, consonant clusters, primary stress).
 * Runs in 0ms with 0 AI cost.
 */
export function generateVietnamesePronunciationTip(
  word: string,
  ipa?: string,
): string {
  const lower = word.trim().toLowerCase();
  const tips: string[] = [];

  if (ipa && ipa.includes('ˈ')) {
    tips.push('Chú ý nhấn mạnh âm tiết ngay sau dấu phẩy trên (ˈ) trong phiên âm IPA.');
  }

  if (lower.endsWith('ed') && lower.length > 4) {
    const beforeEd = lower.slice(0, -2);
    if (/[td]$/.test(beforeEd)) {
      tips.push('Đuôi -ed sau /t/, /d/ đọc thành âm /ɪd/, không nuốt âm cuối.');
    } else if (/(p|k|f|s|sh|ch|x|ce)$/.test(beforeEd)) {
      tips.push('Đuôi -ed sau phụ âm vô thanh bật nhẹ /t/, tránh đọc thành /ɪd/.');
    } else {
      tips.push('Đuôi -ed đọc nhẹ âm hữu thanh /d/ ở cuối từ.');
    }
  } else if (lower.endsWith('es') && /(s|sh|ch|x|z|ge|ce)$/.test(lower.slice(0, -2))) {
    tips.push('Đuôi -es đọc rõ thành /ɪz/, đừng bỏ qua âm gió cuối.');
  } else if (lower.endsWith('tion') || lower.endsWith('sion')) {
    tips.push('Trọng âm rơi ngay trước đuôi -tion/-sion; khép môi tròn khi đọc âm /ʃn/.');
  } else if (lower.includes('th')) {
    tips.push('Đặt nhẹ đầu lưỡi giữa hai hàm răng cho âm "th" (/θ/ hoặc /ð/), tránh đọc thành "t" hay "d".');
  } else if (/(str|thr|scr|spl|pr|tr|br|cr|gr)/.test(lower)) {
    tips.push('Đọc liền mạch cụm phụ âm đầu, tránh chèn thêm âm "ơ" ở giữa.');
  } else if (/[tkpdg]$/.test(lower)) {
    const last = lower[lower.length - 1];
    tips.push(`Bật nhẹ âm cuối /${last}/ để câu nói tự nhiên và không bị nuốt âm.`);
  } else if (/(s|z|ce|se|ze)$/.test(lower)) {
    tips.push('Giữ nhẹ luồng hơi âm gió /s/ hoặc /z/ ở cuối từ.');
  } else if (lower.endsWith('l') || lower.endsWith('le')) {
    tips.push('Cong nhẹ đầu lưỡi chạm chân răng trên cho âm cuối /l/ (dark L).');
  } else if (lower.endsWith('v') || lower.endsWith('ve')) {
    tips.push('Răng trên chạm nhẹ môi dưới tạo rung cho âm cuối /v/.');
  }

  if (tips.length === 0) {
    return 'Đọc rõ trọng âm chính theo IPA và giữ đủ âm cuối khi ghép vào câu.';
  }
  return tips.slice(0, 2).join(' ');
}
