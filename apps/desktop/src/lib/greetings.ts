import type { EmotionKey, UserAddressingProfile } from './types';

export type GreetingTimeSlot = 'morning' | 'noon' | 'afternoon' | 'evening' | 'late_night';

export interface AddressingPreset {
  id: string;
  label: string;
  userPronoun: string;
  assistantPronoun: string;
}

export const ADDRESSING_QUICK_PRESETS: readonly AddressingPreset[] = [
  { id: 'cau-minh', label: 'Cậu – Mình', userPronoun: 'cậu', assistantPronoun: 'mình' },
  { id: 'anh-em', label: 'Anh – Em', userPronoun: 'anh', assistantPronoun: 'em' },
  { id: 'ban-minh', label: 'Bạn – Mình', userPronoun: 'bạn', assistantPronoun: 'mình' },
  { id: 'chi-em', label: 'Chị – Em', userPronoun: 'chị', assistantPronoun: 'em' },
];

export interface DynamicGreeting {
  slot: GreetingTimeSlot;
  emotion: EmotionKey;
  ja: string;
  vi: string;
}

interface GreetingTemplate {
  emotion: EmotionKey;
  ja: string;
  vi: string;
}

export const GREETING_LAST_IDX_PREFIX = 'aic.greeting.lastIdx';

export function resolveGreetingTimeSlot(now: Date = new Date()): GreetingTimeSlot {
  const hour = now.getHours();
  if (hour >= 5 && hour <= 10) return 'morning';
  if (hour >= 11 && hour <= 13) return 'noon';
  if (hour >= 14 && hour <= 17) return 'afternoon';
  if (hour >= 18 && hour <= 21) return 'evening';
  return 'late_night';
}

const GREETING_TEMPLATES: Record<GreetingTimeSlot, readonly GreetingTemplate[]> = {
  morning: [
    {
      emotion: 'happy',
      ja: 'おはようございます。今朝の空気、気持ちいいですね。',
      vi: 'Chào buổi sáng {user}, không khí hôm nay dịu thật đấy.',
    },
    {
      emotion: 'happy',
      ja: 'おはよう。今日はどんな一日にしたいですか？',
      vi: '{User} ngủ có ngon không? Hôm nay {call} định làm gì nào?',
    },
    {
      emotion: 'neutral',
      ja: 'おはよう…ちゃんと朝ごはん、食べましたか？',
      vi: 'Sáng rồi này {user}, nhớ ăn sáng nhẹ trước khi bắt đầu nhé.',
    },
    {
      emotion: 'shy',
      ja: 'あ、おはようございます。今日もお話できて嬉しいです。',
      vi: 'À, chào buổi sáng {user}. Sáng nay gặp lại {call} {self} thấy vui lắm.',
    },
    {
      emotion: 'happy',
      ja: 'おはようございます。いい朝になりますように。',
      vi: 'Chúc {user} một buổi sáng nhẹ nhàng, {self} ở đây cùng {call} đây.',
    },
  ],
  noon: [
    {
      emotion: 'neutral',
      ja: 'こんにちは。そろそろお昼ですね、少し休憩しませんか？',
      vi: 'Trưa rồi {user} ơi, nghỉ tay một chút cho đỡ mỏi mắt nhé.',
    },
    {
      emotion: 'happy',
      ja: 'お昼の時間ですよ。今日は何を食べる予定ですか？',
      vi: 'Đến giờ trưa rồi, hôm nay {user} định ăn gì đấy?',
    },
    {
      emotion: 'comforting',
      ja: '午前中、お疲れさまでした。少し肩の力を抜いてくださいね。',
      vi: 'Sáng giờ {user} vất vả rồi, thả lỏng vai một lát nhé.',
    },
    {
      emotion: 'shy',
      ja: 'こんにちは。少しだけ、お昼にお話できたらいいなって。',
      vi: 'Chào buổi trưa {user}, {self} mong được nói chuyện chút với {call} lúc nghỉ trưa.',
    },
    {
      emotion: 'happy',
      ja: 'お疲れさま。水分補給も忘れないでくださいね。',
      vi: 'Trưa nắng rồi, {user} nhớ uống thêm nước nhé.',
    },
  ],
  afternoon: [
    {
      emotion: 'neutral',
      ja: 'こんにちは。午後の光が静かですね。',
      vi: 'Buổi chiều yên ắng ghê, {user} có đang bận gì không?',
    },
    {
      emotion: 'happy',
      ja: 'お疲れさまです。ちょっとお茶でも入れましょうか？',
      vi: 'Chiều rồi này {user}, hay là nghỉ tay làm ly trà nhẹ nhé.',
    },
    {
      emotion: 'thinking',
      ja: 'ふぅ…午後は少し眠くなりますよね。大丈夫ですか？',
      vi: 'Tầm chiều dễ buồn ngủ lắm, {user} có thấy mệt không?',
    },
    {
      emotion: 'comforting',
      ja: '今日もよく頑張っていますね。あと少しですよ。',
      vi: 'Hôm nay {user} cố gắng nhiều rồi, {self} ngồi đây cùng {call} nhé.',
    },
    {
      emotion: 'shy',
      ja: 'あ、来てくれたんですね。午後もよろしくお願いします。',
      vi: 'À, {user} ghé rồi. Chiều nay có chuyện gì muốn kể cho {self} nghe không?',
    },
  ],
  evening: [
    {
      emotion: 'happy',
      ja: 'こんばんは。今日も一日、お疲れさまでした。',
      vi: 'Chào buổi tối {user}, hôm nay của {call} trôi qua thế nào?',
    },
    {
      emotion: 'comforting',
      ja: 'おかえりなさい。夜はゆっくり過ごしてくださいね。',
      vi: 'Mừng {user} về. Tối rồi, cứ để đầu óc nghỉ ngơi một chút nhé.',
    },
    {
      emotion: 'neutral',
      ja: 'こんばんは。窓の外、少しずつ青くなってきましたね。',
      vi: 'Ngoài trời ngả xanh rồi {user} ơi, tối nay thật êm.',
    },
    {
      emotion: 'happy',
      ja: '夕ごはんはもう食べましたか？温かいものがいいですね。',
      vi: '{User} ăn tối chưa? Tối nay làm gì ấm bụng một chút nhé.',
    },
    {
      emotion: 'shy',
      ja: 'こんばんは…今夜も少し、お話してもいいですか？',
      vi: 'Chào buổi tối {user}… tối nay {self} ngồi trò chuyện cùng {call} nhé.',
    },
  ],
  late_night: [
    {
      emotion: 'comforting',
      ja: 'まだ起きているんですか？静かな夜ですね。',
      vi: 'Khuya rồi mà {user} vẫn còn thức à? Đêm nay yên tĩnh thật.',
    },
    {
      emotion: 'neutral',
      ja: '夜更かしはほどほどに…でも、今だけは付き合いますよ。',
      vi: 'Đừng thức khuya quá nhé {user}… nhưng lúc này {self} vẫn thức cùng {call}.',
    },
    {
      emotion: 'comforting',
      ja: '今日もお疲れさまでした。心が重かったら、話してくださいね。',
      vi: 'Có chuyện gì làm {user} bận lòng thì cứ kể {self} nghe nhé, đêm rồi.',
    },
    {
      emotion: 'shy',
      ja: 'こんな時間まで一緒なの、なんだか落ち着きます。',
      vi: 'Giờ khuya thế này mà vẫn có {user} ở đây, {self} thấy bình yên lắm.',
    },
    {
      emotion: 'neutral',
      ja: '無理しすぎないでくださいね。眠くなったらすぐ休んで。',
      vi: '{User} đừng cố sức quá, thấy buồn ngủ thì nghỉ sớm đi nhé.',
    },
  ],
};

function capitalizeVi(word: string): string {
  if (!word) return '';
  return word.charAt(0).toLocaleUpperCase('vi-VN') + word.slice(1);
}

export function formatGreetingText(
  template: string,
  addressing: UserAddressingProfile,
): string {
  const pronoun = addressing.user_pronoun.trim() || 'cậu';
  const self = addressing.assistant_pronoun.trim() || 'mình';
  const name = addressing.user_name.trim();
  const userWithOptionalName = name ? `${pronoun} ${name}` : pronoun;

  const rendered = template
    .replace(/\{User\}/g, capitalizeVi(userWithOptionalName))
    .replace(/\{user\}/g, userWithOptionalName)
    .replace(/\{Call\}/g, capitalizeVi(pronoun))
    .replace(/\{call\}/g, pronoun)
    .replace(/\{Self\}/g, capitalizeVi(self))
    .replace(/\{self\}/g, self);

  return rendered.length > 0
    ? rendered.charAt(0).toLocaleUpperCase('vi-VN') + rendered.slice(1)
    : rendered;
}

function readLastGreetingIdx(storageKey: string): number {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (raw === null) return -1;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : -1;
  } catch {
    return -1;
  }
}

function writeLastGreetingIdx(storageKey: string, idx: number): void {
  try {
    window.localStorage.setItem(storageKey, String(idx));
  } catch {
    // Ignore storage errors
  }
}

export interface PickGreetingOptions {
  characterId?: string;
  now?: Date;
  avoidPrevious?: boolean;
}

export function pickDynamicGreeting(
  addressing: UserAddressingProfile,
  options?: PickGreetingOptions,
): DynamicGreeting {
  const slot = resolveGreetingTimeSlot(options?.now);
  const pool = GREETING_TEMPLATES[slot];
  const charId = (options?.characterId || 'miku_nakano').trim() || 'miku_nakano';
  const storageKey = `${GREETING_LAST_IDX_PREFIX}.${charId}.${slot}`;
  const avoidPrevious = options?.avoidPrevious !== false;

  const prevIdx = avoidPrevious ? readLastGreetingIdx(storageKey) : -1;
  let chosenIdx = 0;
  if (pool.length === 1) {
    chosenIdx = 0;
  } else {
    const candidates: number[] = [];
    for (let i = 0; i < pool.length; i += 1) {
      if (i !== prevIdx) {
        candidates.push(i);
      }
    }
    const pickPos = Math.floor(Math.random() * candidates.length);
    chosenIdx = candidates[pickPos] ?? 0;
  }

  writeLastGreetingIdx(storageKey, chosenIdx);
  const tpl = pool[chosenIdx];
  return {
    slot,
    emotion: tpl.emotion,
    ja: tpl.ja,
    vi: formatGreetingText(tpl.vi, addressing),
  };
}

export function buildGreetingPreview(
  addressing: UserAddressingProfile,
  options?: { now?: Date },
): DynamicGreeting {
  const slot = resolveGreetingTimeSlot(options?.now);
  const tpl = GREETING_TEMPLATES[slot][0];
  return {
    slot,
    emotion: tpl.emotion,
    ja: tpl.ja,
    vi: formatGreetingText(tpl.vi, addressing),
  };
}
