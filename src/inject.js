/**
 * 注入层：把抽到的条目按合集设置送进上下文。
 *
 * 注入位置学世界书：
 * - chat   聊天记录里，带深度（setExtensionPrompt position=1 IN_CHAT）
 * - prompt 系统提示（position=0 IN_PROMPT）
 * - before 提示词最前（position=2 BEFORE_PROMPT）
 */

import { availableItems } from './state.js';

export const PROMPT_POSITION = { chat: 1, prompt: 0, before: 2 };
export const PROMPT_ROLE = { system: 0, user: 1, assistant: 2 };
export const DIRECTOR_KEY = 'stateEngine:director';

/** 每个合集的注入键。删除合集时要按这个前缀清残留。 */
export function promptKey(deckId) {
    return `stateEngine:deck:${deckId}`;
}

/** 只把条目的内容拼起来，不套任何模板。绑定角色时标题带上角色名。
 *  rendered 是「组合」之后的文本（按条目 id），没有就退回条目原文。 */
export function compileDeckText(deck, items, rendered = {}) {
    // 纯图片条目（勾了「只显示图片」且确实有图）不进提示词：图片地址不发给 AI，文本也不发。
    const usable = (items || []).filter((item) => !(item.imageOnly === true && item.image));
    if (usable.length === 0) {
        return '';
    }
    const binding = deck.binding || {};
    const owner = binding.type !== 'none' ? String(binding.name || '').trim() : '';
    const head = owner ? `【${owner}·${deck.name}】` : `【${deck.name}】`;
    const body = usable
        .map((item) => String((rendered && rendered[item.id]) ?? item.text ?? ''))
        .join('\n');
    return `${head}\n${body}`;
}

/** 把一个合集的当前值写进（或清出）上下文。 */
export function injectDeck(ctx, deck, items, rendered = {}) {
    if (!ctx?.setExtensionPrompt) {
        return;
    }
    const key = promptKey(deck.id);
    const text = compileDeckText(deck, items, rendered);
    if (!text) {
        ctx.setExtensionPrompt(key, '', PROMPT_POSITION.chat, 0, false, PROMPT_ROLE.system);
        return;
    }
    const inject = deck.inject || {};
    const position = PROMPT_POSITION[inject.position] ?? PROMPT_POSITION.chat;
    const role = PROMPT_ROLE[inject.role] ?? PROMPT_ROLE.system;
    const depth = position === PROMPT_POSITION.chat ? Math.max(0, Number(inject.depth) || 0) : 0;
    ctx.setExtensionPrompt(key, text, position, depth, false, role);
}

/** 清掉所有合集注入，并顺手清理已经删除的合集留下的键。 */
export function clearInjections(ctx, decks = []) {
    if (!ctx?.setExtensionPrompt) {
        return;
    }
    const alive = new Set(decks.map((deck) => promptKey(deck.id)));
    for (const key of Object.keys(ctx.extensionPrompts || {})) {
        if (key.startsWith('stateEngine:deck:') && !alive.has(key)) {
            ctx.setExtensionPrompt(key, '', 0, 0, false, 0);
        }
    }
    for (const deck of decks) {
        ctx.setExtensionPrompt(promptKey(deck.id), '', 0, 0, false, 0);
    }
    ctx.setExtensionPrompt(DIRECTOR_KEY, '', PROMPT_POSITION.chat, 0, false, PROMPT_ROLE.system);
}

/** 默认的 AI 判定说明（可以在面板里改）。清单由代码统一追加在最后，模板里不用再写。 */
export const DEFAULT_AI_TEMPLATE = [
    '你可以在剧情自然需要时申请获取清单的指导。先在心里过一遍：',
    '1. 观察：这一轮发生在什么场景？角色正在做什么？我收到的清单可以调用什么？',
    '2. 判断：是否需要做出一些改变？（推进剧情，更换服装，调整姿势等）',
    '3. 克制：依据收到的清单类型进行申请；同一件事不要连续两轮申请。',
    '注意！',
    '1、决定申请时，首先要停下当前合集的状态，在回复的最后单独一行输出标记，格式：<!--SE-END:合集id-->，然后申请新状态，在回复的最后单独一行输出标记，格式：<!--SE:合集id-->',
    '2、停止和申请的标记要一同输出，只输出标记本身，不需要解释，也不需要重复清单内容。',
    '3、可同时申请的合集数量并没有限制，你能看到的合集ID都在可申请范围',
    '4、可停止的合集同样没有数量限制',
    '5、注意申请使用的是合集ID而非内容或名称',
].join('\n');

/**
 * AI 判定触发用的「导演提示」。
 * 只列合集自己开了 trigger.ai 的；模板由用户编辑，{{decks}} 会被替换。
 * itemsByDeck 用来把每份清单的可选项一并告诉模型，否则它不知道库里有什么。
 * contextInfo.currentByDeck / contextInfo.done 用来告诉模型「现在是哪一条、后面还有哪些」，
 * 尤其是嵌套的剧情线：模型得知道下一章是什么，才判断得出该不该申请下一轮。
 */
export function buildDirectorPrompt(decks, template = '', itemsByDeck = {}, contextInfo = {}) {
    const currentByDeck = contextInfo.currentByDeck || {};
    const done = contextInfo.done instanceof Set ? contextInfo.done : new Set(contextInfo.done || []);
    const state = contextInfo.state || null;
    const usable = decks.filter((deck) => deck.enabled !== false && deck.trigger?.ai === true);
    // 有些合集不是靠 AI 触发，而是靠 AI 决定「什么时候结束」。
    const endable = decks.filter((deck) => deck.enabled !== false
        && deck.hold?.mode === 'ai'
        && deck.trigger?.ai !== true);
    const lockName = String(contextInfo.lockName || '').trim();
    if (usable.length === 0 && endable.length === 0) {
        return lockName
            ? `现在「${lockName}」开着不可打断，它压住的清单暂时休眠；眼下没有能申请的清单。`
            : '';
    }

    const nameOf = (deckId, itemId) => {
        const items = Array.isArray(itemsByDeck[deckId]) ? itemsByDeck[deckId] : [];
        return String(items.find((item) => item?.id === itemId)?.name || '').trim();
    };
    const currentNames = (deckId) => (Array.isArray(currentByDeck[deckId]) ? currentByDeck[deckId] : [])
        .map((id) => nameOf(deckId, id))
        .filter(Boolean);
    // 真正现在能抽到的条目：冷却、权重、一次性、前置、排除都算过之后的结果。
    const availableIds = (deck) => {
        if (!state || !deck) {
            return null;
        }
        try {
            return new Set(availableItems(state, deck).map((item) => item?.id).filter(Boolean));
        } catch {
            return null;
        }
    };
    const splitPending = (deck, items) => {
        const avail = availableIds(deck);
        const pending = [];
        const locked = [];
        for (const item of items) {
            const id = item?.id;
            if (!id || done.has(`${deck.id}::${id}`)) {
                continue;
            }
            const name = String(item.name || '').trim();
            if (!name) {
                continue;
            }
            if (!avail || avail.has(id)) {
                pending.push(name);
            } else if (Number(item.weight) > 0) {
                locked.push(name);
            }
        }
        return { pending, locked };
    };

    const lines = usable.map((deck) => {
        const extra = String(deck.aiPrompt || '').trim();
        const items = Array.isArray(itemsByDeck[deck.id]) ? itemsByDeck[deck.id] : [];
        const cur = currentNames(deck.id);
        const { pending, locked } = splitPending(deck, items);
        // 挂在它下面的支线：把每条支线当前停在哪、后面还有哪几幕告诉模型。
        const children = decks.filter((item) => item.parent === deck.id && item.enabled !== false);
        // 合集可以选「只给 AI 合集名」，不把里面有什么条目告诉它。
        const hideItems = deck.reveal === 'deck';
        const parts = [];
        if (cur.length) {
            parts.push(`当前：${cur.join('、')}`);
        }
        if (!hideItems && pending.length) {
            const more = pending.length > 12 ? '…' : '';
            parts.push(`可申请：${pending.slice(0, 12).join('、')}${more}`);
        }
        if (!hideItems && locked.length) {
            const more = locked.length > 6 ? '…' : '';
            parts.push(`还没解锁：${locked.slice(0, 6).join('、')}${more}`);
        }
        // 纯容器合集（自己没条目、只有支线）不写「空清单」，免得模型以为它没用。
        if (!cur.length && !pending.length && !locked.length && items.length === 0 && children.length === 0) {
            parts.push('（空清单）');
        }
        if (children.length > 0) {
            const childLines = children.map((child) => {
                const childCur = currentNames(child.id);
                const childItems = Array.isArray(itemsByDeck[child.id]) ? itemsByDeck[child.id] : [];
                const { pending: childPending } = splitPending(child, childItems);
                const childHide = child.reveal === 'deck';
                const bits = [];
                if (childCur.length) {
                    bits.push(`当前：${childCur.join('、')}`);
                }
                if (!childHide && childPending.length) {
                    bits.push(`接下来：${childPending.slice(0, 8).join('、')}`);
                }
                return `  └ ${child.name}｜${bits.join('｜')}｜推进它就申请抽「${deck.name}」`;
            });
            parts.push(`支线：\n${childLines.join('\n')}`);
        }
        if (extra) {
            parts.push(`说明：${extra}`);
        }
        const tail = parts.join('｜');
        return `- ${deck.name}（<!--SE:${deck.id}-->）${tail ? `｜${tail}` : ''}`;
    });
    // 模板在前（判断依据），「怎么结束」再往后，清单单独成块放最后——
    // 模型最后看到的就是「能申请什么」，不会被前面一长段说明稀释掉。
    const baseTemplate = String(template || DEFAULT_AI_TEMPLATE).replace('{{decks}}', '').trimEnd();
    const listBlock = usable.length > 0
        ? [
            '===== 可申请的清单（决定申请时，在回复最后单独一行写对应的标记，只写标记） =====',
            ...lines,
        ].join('\n')
        : '';
    const endLines = endable.map((deck) => `- ${deck.name}：<!--SE-END:${deck.id}--> 然后 <!--SE:${deck.id}-->`);
    const endBlock = endable.length > 0
        ? [
            '===== 什么时候结束（只有下面这些内容已经彻底演完、该换下一段了，才写） =====',
            '1. 先写结束标记；2. 紧接着写换下一段的申请。',
            '没演完就什么都不要写——只写申请不会换，写了也白写。',
            ...endLines,
        ].join('\n')
        : '';
    const blocks = [baseTemplate, endBlock, listBlock].filter(Boolean);
    return blocks.join('\n\n');
}
