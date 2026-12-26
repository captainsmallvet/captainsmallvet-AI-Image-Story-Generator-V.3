// Dual-Layer Resilient Gemini AI Engine with Smart Cascade Fallback & Future-Proof Model Registry
import { GoogleGenAI, Part } from "@google/genai";
import { 
    STYLE_PROMPT_PREFIXES, 
    ImageStyleKey, 
    ImageModelKey, 
    AspectRatio, 
    StoryLanguageKey, 
    StoryStyleKey, 
    ReasoningModelKey 
} from "../constants";
import { 
    buildSmartFallbackCascade 
} from "./centralModelService";
import { 
    shouldUseDirectClientCalls 
} from "../utils/environmentUtils";
import { aiLogService } from "./aiLogService";
import { getNextStyleContext, saveStyleLineHistory } from "../utils/storyStyleAngles";

// Internal tracker for the active API Key
let currentActiveApiKey = typeof window !== 'undefined' ? (localStorage.getItem('user_api_key') || '') : '';

/**
 * Updates the API key used for all services.
 * Prioritizes keys from the UI / LocalStorage.
 */
export const updateActiveApiKey = (key: string) => {
    if (key && key !== 'no API key' && key.trim().length > 0) {
        currentActiveApiKey = key.trim();
    } else {
        currentActiveApiKey = process.env.API_KEY || '';
    }
};

export const getActiveApiKey = (): string => {
    return currentActiveApiKey;
};

/**
 * Creates a standardized AbortError
 */
export const createAbortError = (message: string = 'Operation cancelled by user'): Error => {
    const err = new Error(message);
    err.name = 'AbortError';
    return err;
};

/**
 * Detects whether an error is a user-initiated cancellation / AbortError
 */
export const isAbortError = (err: unknown): boolean => {
    if (!err) return false;
    if (err instanceof DOMException && err.name === 'AbortError') return true;
    if (err instanceof Error) {
        if (err.name === 'AbortError') return true;
        const msg = err.message.toLowerCase();
        if (msg.includes('aborted') || msg.includes('cancelled by user') || msg.includes('canceled by user')) {
            return true;
        }
    }
    return false;
};

/**
 * Wraps a promise so it rejects immediately when an AbortSignal fires
 */
const withAbortSignal = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(createAbortError());

    return new Promise<T>((resolve, reject) => {
        const onAbort = () => {
            reject(createAbortError());
        };
        signal.addEventListener('abort', onAbort, { once: true });

        promise.then(
            (val) => {
                signal.removeEventListener('abort', onAbort);
                resolve(val);
            },
            (err) => {
                signal.removeEventListener('abort', onAbort);
                reject(err);
            }
        );
    });
};

/**
 * Internal helper to get a fresh AI client with the most up-to-date key
 */
const getAi = () => {
    return new GoogleGenAI({ apiKey: currentActiveApiKey });
};

// Helper to parse base64 data URL
const parseDataUrl = (dataUrl: string): { mimeType: string; data: string } => {
    const [header, data] = dataUrl.split(',');
    const mimeType = header?.match(/:(.*?);/)?.[1] ?? 'image/png';
    return { mimeType, data: data || '' };
};

/**
 * Executes a client-side call with smart cascade fallback and execution tracking
 */
async function runWithClientCascade<T>(
    actionName: string,
    requestedModel: string,
    taskType: 'text' | 'image',
    executor: (ai: GoogleGenAI, model: string, signal?: AbortSignal) => Promise<T>,
    signal?: AbortSignal
): Promise<T> {
    if (signal?.aborted) {
        const err = createAbortError();
        aiLogService.addLog({
            action: actionName,
            requestedModel,
            actualModel: 'none',
            fallbackOccurred: false,
            fallbackPath: [],
            latencyMs: 0,
            keySource: currentActiveApiKey ? 'client-storage' : 'server-env',
            status: 'cancelled',
            environment: 'direct-client',
            summary: 'Cancelled by user before execution'
        });
        throw err;
    }

    const startTime = Date.now();
    const modelsToTry = buildSmartFallbackCascade(requestedModel, taskType);
    const fallbackPath: string[] = [];
    let lastError: Error | null = null;
    const ai = getAi();

    for (const model of modelsToTry) {
        if (signal?.aborted) {
            const abortErr = createAbortError();
            aiLogService.addLog({
                action: actionName,
                requestedModel,
                actualModel: 'none',
                fallbackOccurred: fallbackPath.length > 0,
                fallbackPath,
                latencyMs: Date.now() - startTime,
                keySource: currentActiveApiKey ? 'client-storage' : 'server-env',
                status: 'cancelled',
                environment: 'direct-client',
                summary: `Cancelled by user after ${Date.now() - startTime}ms`
            });
            throw abortErr;
        }

        try {
            fallbackPath.push(model);
            const result = await withAbortSignal(executor(ai, model, signal), signal);
            const latencyMs = Date.now() - startTime;
            const fallbackOccurred = model !== requestedModel;

            aiLogService.addLog({
                action: actionName,
                requestedModel,
                actualModel: model,
                fallbackOccurred,
                fallbackPath,
                latencyMs,
                keySource: currentActiveApiKey ? 'client-storage' : 'server-env',
                status: fallbackOccurred ? 'fallback_success' : 'success',
                environment: 'direct-client',
                summary: `Successfully completed via ${model} in ${latencyMs}ms`
            });

            return result;
        } catch (err: any) {
            if (signal?.aborted || isAbortError(err)) {
                const latencyMs = Date.now() - startTime;
                aiLogService.addLog({
                    action: actionName,
                    requestedModel,
                    actualModel: 'none',
                    fallbackOccurred: fallbackPath.length > 1,
                    fallbackPath,
                    latencyMs,
                    keySource: currentActiveApiKey ? 'client-storage' : 'server-env',
                    status: 'cancelled',
                    environment: 'direct-client',
                    summary: `Cancelled by user during ${model} (${latencyMs}ms)`
                });
                throw createAbortError();
            }
            lastError = err;
            console.warn(`[Client Cascade] Model '${model}' failed: ${err.message || err}. Cascade advancing...`);
        }
    }

    const latencyMs = Date.now() - startTime;
    aiLogService.addLog({
        action: actionName,
        requestedModel,
        actualModel: 'none',
        fallbackOccurred: true,
        fallbackPath,
        latencyMs,
        keySource: currentActiveApiKey ? 'client-storage' : 'server-env',
        status: 'error',
        environment: 'direct-client',
        errorDetails: lastError?.message || 'Cascade exhausted',
        summary: `Failed after attempting ${fallbackPath.length} models: ${lastError?.message}`
    });

    throw lastError || new Error(`All models failed for action '${actionName}'.`);
}

/**
 * Text & Story Generation with Dual-Layer Routing (Proxy vs Direct)
 */
async function executeTextTask(
    actionName: string,
    prompt: string,
    requestedModel: ReasoningModelKey = 'gemini-3.8-flash',
    systemInstruction?: string,
    signal?: AbortSignal
): Promise<string> {
    if (signal?.aborted) {
        throw createAbortError();
    }

    const useDirect = shouldUseDirectClientCalls();

    if (!useDirect) {
        // AI Studio Environment: Route via Server-Side Proxy
        const startTime = Date.now();
        try {
            const res = await fetch('/api/ai/generate-text', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-gemini-api-key': currentActiveApiKey || ''
                },
                body: JSON.stringify({
                    prompt,
                    model: requestedModel,
                    systemInstruction
                }),
                signal
            });

            const data = await res.json();
            if (!res.ok) {
                throw new Error(data.error || `Server responded with ${res.status}`);
            }

            aiLogService.addLog({
                action: actionName,
                requestedModel,
                actualModel: data.actualModel || requestedModel,
                fallbackOccurred: Boolean(data.fallbackOccurred),
                fallbackPath: data.fallbackPath || [requestedModel],
                latencyMs: data.latencyMs || (Date.now() - startTime),
                keySource: data.keySource || 'server-env',
                status: data.fallbackOccurred ? 'fallback_success' : 'success',
                environment: 'ai-studio-proxy',
                summary: `Generated via server proxy (${data.actualModel || requestedModel})`
            });

            return data.text || '';
        } catch (error: any) {
            if (signal?.aborted || isAbortError(error)) {
                const latencyMs = Date.now() - startTime;
                aiLogService.addLog({
                    action: actionName,
                    requestedModel,
                    actualModel: 'none',
                    fallbackOccurred: false,
                    fallbackPath: [requestedModel],
                    latencyMs,
                    keySource: currentActiveApiKey ? 'client-header' : 'server-env',
                    status: 'cancelled',
                    environment: 'ai-studio-proxy',
                    summary: `Cancelled by user after ${latencyMs}ms`
                });
                throw createAbortError();
            }

            console.warn(`[Proxy Attempt Failed] Switching to direct client fallback:`, error.message);
            // Fallback to direct client if proxy is unavailable
            return runWithClientCascade(actionName, requestedModel, 'text', async (ai, model, abortSig) => {
                const config: any = {};
                if (systemInstruction) config.systemInstruction = systemInstruction;
                if (abortSig) config.abortSignal = abortSig;
                const response = await ai.models.generateContent({
                    model,
                    contents: prompt,
                    config: Object.keys(config).length > 0 ? config : undefined
                });
                return response.text || '';
            }, signal);
        }
    }

    // Direct Client Mode
    return runWithClientCascade(actionName, requestedModel, 'text', async (ai, model, abortSig) => {
        const config: any = {};
        if (systemInstruction) config.systemInstruction = systemInstruction;
        if (abortSig) config.abortSignal = abortSig;
        const response = await ai.models.generateContent({
            model,
            contents: prompt,
            config: Object.keys(config).length > 0 ? config : undefined
        });
        return response.text || '';
    }, signal);
}

export const generateFromText = async (
    prompt: string,
    count: 1 | 4,
    aspectRatio: AspectRatio,
    style: ImageStyleKey,
    model: ImageModelKey,
    signal?: AbortSignal
): Promise<string[]> => {
    if (signal?.aborted) throw createAbortError();

    const fullPrompt = `${STYLE_PROMPT_PREFIXES[style]} ${prompt}`;
    const useDirect = shouldUseDirectClientCalls();

    if (!useDirect) {
        const startTime = Date.now();
        try {
            const res = await fetch('/api/ai/generate-images', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-gemini-api-key': currentActiveApiKey || ''
                },
                body: JSON.stringify({
                    prompt: fullPrompt,
                    model,
                    count,
                    aspectRatio
                }),
                signal
            });

            const data = await res.json();
            if (!res.ok) {
                throw new Error(data.error || `Server responded with ${res.status}`);
            }

            aiLogService.addLog({
                action: 'generateFromText',
                requestedModel: model,
                actualModel: data.actualModel || model,
                fallbackOccurred: Boolean(data.fallbackOccurred),
                fallbackPath: data.fallbackPath || [model],
                latencyMs: data.latencyMs || (Date.now() - startTime),
                keySource: data.keySource || 'server-env',
                status: data.fallbackOccurred ? 'fallback_success' : 'success',
                environment: 'ai-studio-proxy',
                summary: `Images generated using ${data.actualModel || model}`
            });

            return data.images || [];
        } catch (error: any) {
            if (signal?.aborted || isAbortError(error)) {
                const latencyMs = Date.now() - startTime;
                aiLogService.addLog({
                    action: 'generateFromText',
                    requestedModel: model,
                    actualModel: 'none',
                    fallbackOccurred: false,
                    fallbackPath: [model],
                    latencyMs,
                    keySource: currentActiveApiKey ? 'client-header' : 'server-env',
                    status: 'cancelled',
                    environment: 'ai-studio-proxy',
                    summary: `Image generation cancelled by user after ${latencyMs}ms`
                });
                throw createAbortError();
            }
            console.warn("[Proxy Image Fail] Falling back to direct client execution:", error);
        }
    }

    return runWithClientCascade('generateFromText', model, 'image', async (ai, activeModel, abortSig) => {
        if (activeModel.includes('imagen')) {
            const response = await ai.models.generateImages({
                model: activeModel,
                prompt: fullPrompt,
                config: {
                    numberOfImages: count,
                    aspectRatio,
                    outputMimeType: 'image/png',
                    ...(abortSig ? { abortSignal: abortSig } : {})
                },
            });
            return (response.generatedImages || []).map(img => `data:image/png;base64,${img.image.imageBytes}`);
        } else {
            const response = await ai.models.generateContent({
                model: activeModel,
                contents: { parts: [{ text: fullPrompt }] },
                config: {
                    ...(abortSig ? { abortSignal: abortSig } : {}),
                    imageConfig: {
                        aspectRatio: aspectRatio,
                    }
                },
            });
            
            const images: string[] = [];
            for (const part of response.candidates?.[0]?.content?.parts ?? []) {
                if (part.inlineData) {
                    images.push(`data:${part.inlineData.mimeType};base64,${part.inlineData.data}`);
                }
            }
            if (images.length === 0) {
                throw new Error(`Generation failed for model ${activeModel}.`);
            }
            return images;
        }
    }, signal);
};

export const generateFromImageAndText = async (
    prompt: string, 
    referenceImages: string[],
    signal?: AbortSignal
): Promise<string[]> => {
    if (signal?.aborted) throw createAbortError();

    const useDirect = shouldUseDirectClientCalls();
    const targetModel = 'gemini-3.1-flash-image';

    if (!useDirect) {
        const startTime = Date.now();
        try {
            const res = await fetch('/api/ai/generate-images', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-gemini-api-key': currentActiveApiKey || ''
                },
                body: JSON.stringify({
                    prompt,
                    model: targetModel,
                    referenceImages
                }),
                signal
            });

            const data = await res.json();
            if (!res.ok) {
                throw new Error(data.error || 'Failed to generate image from reference');
            }

            aiLogService.addLog({
                action: 'generateFromImageAndText',
                requestedModel: targetModel,
                actualModel: data.actualModel || targetModel,
                fallbackOccurred: Boolean(data.fallbackOccurred),
                fallbackPath: data.fallbackPath || [targetModel],
                latencyMs: data.latencyMs || (Date.now() - startTime),
                keySource: data.keySource || 'server-env',
                status: 'success',
                environment: 'ai-studio-proxy'
            });

            return data.images || [];
        } catch (e) {
            if (signal?.aborted || isAbortError(e)) {
                aiLogService.addLog({
                    action: 'generateFromImageAndText',
                    requestedModel: targetModel,
                    actualModel: 'none',
                    fallbackOccurred: false,
                    fallbackPath: [targetModel],
                    latencyMs: Date.now() - startTime,
                    keySource: currentActiveApiKey ? 'client-header' : 'server-env',
                    status: 'cancelled',
                    environment: 'ai-studio-proxy',
                    summary: 'Cancelled by user'
                });
                throw createAbortError();
            }
            console.warn('[Proxy Ref Gen Fail] Fallback to direct client', e);
        }
    }

    return runWithClientCascade('generateFromImageAndText', targetModel, 'image', async (ai, model, abortSig) => {
        const parts: Part[] = [];
        for (const refImage of referenceImages) {
            const { mimeType, data } = parseDataUrl(refImage);
            parts.push({ inlineData: { mimeType, data } });
        }
        parts.push({ text: prompt });

        const response = await ai.models.generateContent({
            model,
            contents: { parts },
            config: abortSig ? { abortSignal: abortSig } : undefined
        });

        const images: string[] = [];
        for (const part of response.candidates?.[0]?.content?.parts ?? []) {
            if (part.inlineData) {
                images.push(`data:${part.inlineData.mimeType};base64,${part.inlineData.data}`);
            }
        }
        if (images.length === 0) {
            throw new Error("Generation failed. No image returned.");
        }
        return images;
    }, signal);
};

export const describeImage = async (
    imageSrc: string, 
    model: ReasoningModelKey = 'gemini-3.8-flash',
    signal?: AbortSignal
): Promise<string> => {
    if (signal?.aborted) throw createAbortError();

    const prompt = "Describe this image in detail. You must generate a single, complete, and highly optimized image generation prompt designed specifically for Google Gemini / Imagen models. Make it elegant, vivid, and beautifully composed. Do NOT offer multiple choices, options, lists, introductory text, conversational greetings, or any markdown code blocks. Output ONLY the raw final prompt text directly as a single option for image generation.";
    const useDirect = shouldUseDirectClientCalls();

    if (!useDirect) {
        const startTime = Date.now();
        try {
            const res = await fetch('/api/ai/describe-image', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-gemini-api-key': currentActiveApiKey || ''
                },
                body: JSON.stringify({
                    imageSrc,
                    prompt,
                    model
                }),
                signal
            });

            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Failed to describe image');

            aiLogService.addLog({
                action: 'describeImage',
                requestedModel: model,
                actualModel: data.actualModel || model,
                fallbackOccurred: Boolean(data.fallbackOccurred),
                fallbackPath: data.fallbackPath || [model],
                latencyMs: data.latencyMs || (Date.now() - startTime),
                keySource: data.keySource || 'server-env',
                status: 'success',
                environment: 'ai-studio-proxy'
            });

            return data.text || '';
        } catch (e) {
            if (signal?.aborted || isAbortError(e)) {
                aiLogService.addLog({
                    action: 'describeImage',
                    requestedModel: model,
                    actualModel: 'none',
                    fallbackOccurred: false,
                    fallbackPath: [model],
                    latencyMs: Date.now() - startTime,
                    keySource: currentActiveApiKey ? 'client-header' : 'server-env',
                    status: 'cancelled',
                    environment: 'ai-studio-proxy',
                    summary: 'Cancelled by user'
                });
                throw createAbortError();
            }
            console.warn('[Proxy Describe Fail] Direct client fallback', e);
        }
    }

    return runWithClientCascade('describeImage', model, 'text', async (ai, activeModel, abortSig) => {
        const { mimeType, data } = parseDataUrl(imageSrc);
        const response = await ai.models.generateContent({
            model: activeModel,
            contents: {
                parts: [
                    { inlineData: { mimeType, data } },
                    { text: prompt }
                ]
            },
            config: abortSig ? { abortSignal: abortSig } : undefined
        });
        return response.text || "";
    }, signal);
};

export const suggestCaption = async (
    imageSrc: string, 
    model: ReasoningModelKey = 'gemini-3.8-flash', 
    maxLength: number = 100,
    signal?: AbortSignal
): Promise<string> => {
    if (signal?.aborted) throw createAbortError();

    const prompt = `Suggest an engaging caption for this image suitable for social media. Max ${maxLength} characters. Respond with only the caption text.`;
    const useDirect = shouldUseDirectClientCalls();

    if (!useDirect) {
        const startTime = Date.now();
        try {
            const res = await fetch('/api/ai/describe-image', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-gemini-api-key': currentActiveApiKey || ''
                },
                body: JSON.stringify({
                    imageSrc,
                    prompt,
                    model
                }),
                signal
            });

            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'Failed to suggest caption');

            aiLogService.addLog({
                action: 'suggestCaption',
                requestedModel: model,
                actualModel: data.actualModel || model,
                fallbackOccurred: Boolean(data.fallbackOccurred),
                fallbackPath: data.fallbackPath || [model],
                latencyMs: data.latencyMs || (Date.now() - startTime),
                keySource: data.keySource || 'server-env',
                status: 'success',
                environment: 'ai-studio-proxy'
            });

            return (data.text || "").replace(/["']/g, "");
        } catch (e) {
            if (signal?.aborted || isAbortError(e)) {
                aiLogService.addLog({
                    action: 'suggestCaption',
                    requestedModel: model,
                    actualModel: 'none',
                    fallbackOccurred: false,
                    fallbackPath: [model],
                    latencyMs: Date.now() - startTime,
                    keySource: currentActiveApiKey ? 'client-header' : 'server-env',
                    status: 'cancelled',
                    environment: 'ai-studio-proxy',
                    summary: 'Cancelled by user'
                });
                throw createAbortError();
            }
            console.warn('[Proxy Caption Fail] Direct client fallback', e);
        }
    }

    return runWithClientCascade('suggestCaption', model, 'text', async (ai, activeModel, abortSig) => {
        const { mimeType, data } = parseDataUrl(imageSrc);
        const response = await ai.models.generateContent({
            model: activeModel,
            contents: {
                parts: [
                    { inlineData: { mimeType, data } },
                    { text: prompt }
                ]
            },
            config: abortSig ? { abortSignal: abortSig } : undefined
        });
        return (response.text || "").replace(/["']/g, "");
    }, signal);
};

export const enhancePrompt = async (
    prompt: string, 
    model: ReasoningModelKey = 'gemini-3.8-flash',
    signal?: AbortSignal
): Promise<string> => {
    const systemPrompt = `You are an expert image prompt engineer for Gemini and Imagen models. Enhance the following draft prompt into a single, complete, ultra-vivid, beautifully detailed, and highly optimized prompt for Gemini to generate a spectacular image. Do NOT provide multiple options, menus, choices, suggestions, introductory text, explanations, or quotes/markdown. Return ONLY the final complete prompt text directly as a single result.\nDraft prompt: "${prompt}"`;
    const result = await executeTextTask('enhancePrompt', systemPrompt, model, undefined, signal);
    return result.replace(/["']/g, "").trim();
};

export const generateConcept = async (
    story: string, 
    model: ReasoningModelKey = 'gemini-3.8-flash',
    signal?: AbortSignal
): Promise<string> => {
    const prompt = `You are an expert prompt engineer. Convert the key scene of this story into a single, perfect, and most complete image generation prompt designed specifically for Google Gemini / Imagen models. Focus on aesthetic details, lighting, and composition. Do NOT provide lists, options, choices, suggestions, or introductory commentary. Output ONLY the raw final prompt text directly as a single option.\nStory: "${story}"`;
    return executeTextTask('generateConcept', prompt, model, undefined, signal);
};

export const expandImage = (
    imageSrc: string, 
    targetAspectRatio: AspectRatio,
    signal?: AbortSignal
): Promise<string[]> => {
    if (signal?.aborted) return Promise.reject(createAbortError());

    return new Promise((resolve, reject) => {
        const onAbort = () => reject(createAbortError());
        signal?.addEventListener('abort', onAbort, { once: true });

        const img = new Image();
        img.onload = async () => {
            if (signal?.aborted) {
                signal.removeEventListener('abort', onAbort);
                return reject(createAbortError());
            }
            const originalWidth = img.width;
            const originalHeight = img.height;
            const originalRatio = originalWidth / originalHeight;
            const [targetW, targetH] = targetAspectRatio.split(':').map(Number);
            const targetRatio = targetW / targetH;
            const canvas = document.createElement('canvas');
            let xOffset = 0;
            let yOffset = 0;
            if (targetRatio > originalRatio) {
                canvas.height = originalHeight;
                canvas.width = Math.round(originalHeight * targetRatio);
                xOffset = (canvas.width - originalWidth) / 2;
                yOffset = 0;
            } else {
                canvas.width = originalWidth;
                canvas.height = Math.round(originalWidth / targetRatio);
                xOffset = 0;
                yOffset = (canvas.height - originalHeight) / 2;
            }
            const ctx = canvas.getContext('2d');
            if (!ctx) {
                signal?.removeEventListener('abort', onAbort);
                return reject(new Error('Could not get canvas context'));
            }
            ctx.drawImage(img, xOffset, yOffset, originalWidth, originalHeight);
            const compositeImageBase64 = canvas.toDataURL('image/png');
            const prompt = `Expand the scene seamlessly to ${targetAspectRatio}. Match original style.`;
            
            try {
                const images = await generateFromImageAndText(prompt, [compositeImageBase64], signal);
                signal?.removeEventListener('abort', onAbort);
                resolve(images);
            } catch (error) {
                signal?.removeEventListener('abort', onAbort);
                reject(error);
            }
        };
        img.onerror = () => {
            signal?.removeEventListener('abort', onAbort);
            reject(new Error('Failed to load image.'));
        };
        img.src = imageSrc;
    });
};

export const generateNextSentence = async (
    story: string,
    language: StoryLanguageKey,
    style: StoryStyleKey,
    model: ReasoningModelKey = 'gemini-3.8-flash',
    signal?: AbortSignal
): Promise<string> => {
    const langMap: Record<StoryLanguageKey, string> = {
        thai: 'Thai (ภาษาไทย)',
        english: 'English',
        contextual: 'match the language of the existing story (or Thai if empty)',
    };
    const { styleName, angle, avoidCliches, recentSnippets, varietyCode } = getNextStyleContext(style);
    const hasStory = story.trim().length > 0;
    const isPoem = style === 'thai_poem';

    const clicheBlock = avoidCliches ? `\n- ข้อควรหลีกเลี่ยง: ${avoidCliches}` : '';
    const recentBlock = recentSnippets.length > 0
        ? `\n\nตัวอย่างประโยค/แนวคิดที่เคยสร้างไปแล้วในสไตล์นี้ (ห้ามใช้ไอเดียหรือถ้อยคำซ้ำ):\n${recentSnippets.map((item, idx) => `${idx + 1}. ${item}`).join('\n')}`
        : '';

    const taskInstruction = isPoem
        ? (hasStory
            ? 'เขียนกลอนต่อจากเนื้อเรื่องด้านบนอีก 1 บทหรือ 1 วรรคที่สัมผัสคล้องจองกลมกลืน'
            : 'เริ่มแต่งกลอนบทใหม่ 1 บทสั้นๆ ที่ไพเราะและชวนติดตาม')
        : (hasStory
            ? 'เขียนต่อจากเนื้อเรื่องด้านบนอีกเพียง 1 ประโยคที่ไหลลื่นและเชื่อมต่ออย่างเป็นธรรมชาติ'
            : 'เปิดเรื่องใหม่ด้วยเพียง 1 ประโยคที่น่าสนใจและชวนให้เขียนต่อ');

    const prompt = `คุณคือนักเขียนมืออาชีพที่ถ่ายทอดงานเขียนได้หลากหลายแง่มุม ไม่ซ้ำซาก

คำสั่งสำหรับรอบนี้ (รหัสความหลากหลาย: ${varietyCode}):
- งานที่ต้องทำ: ${taskInstruction}
- ภาษาที่ใช้: ${langMap[language]}
- สไตล์การเล่าเรื่อง: "${styleName}" (${style})
- แง่มุม/ทิศทางบังคับสำหรับรอบนี้: "${angle}"${clicheBlock}${recentBlock}

${hasStory ? `เนื้อเรื่องปัจจุบัน:\n${story.trim()}` : 'ยังไม่มีเนื้อเรื่องก่อนหน้า โปรดเริ่มเปิดประเด็นใหม่ให้ตรงกับสไตล์และแง่มุมที่กำหนด'}

ข้อสำคัญ:
- ตอบเฉพาะข้อความที่แต่งเพิ่มโดยตรงทันที
- ไม่ต้องมีคำเกริ่นนำ, หัวข้อ, เลขข้อ, เครื่องหมายคำพูดครอบทั้งหมด หรือ markdown backticks ใดๆ`;

    const result = await executeTextTask('generateNextSentence', prompt, model, undefined, signal);
    const trimmed = result.trim();

    if (trimmed && !signal?.aborted) {
        saveStyleLineHistory(style, trimmed);
    }

    return trimmed;
};

export const generateStoryCaption = async (
    story: string, 
    model: ReasoningModelKey = 'gemini-3.8-flash', 
    language: 'English' | 'Thai' = 'English', 
    maxLength: number = 100,
    signal?: AbortSignal
): Promise<string> => {
    const lang = language === 'Thai' ? 'Thai' : 'English';
    const prompt = `Create a catchy caption for this story in ${lang}. Max ${maxLength} characters. Respond with only the caption text.\nStory: ${story}`;
    const result = await executeTextTask('generateStoryCaption', prompt, model, undefined, signal);
    return result.trim();
};

export const polishStory = async (
    story: string, 
    model: ReasoningModelKey = 'gemini-3.8-flash',
    signal?: AbortSignal
): Promise<string> => {
    const prompt = `Rewrite this story elegantly. Do not change plot.\nStory: ${story}`;
    const result = await executeTextTask('polishStory', prompt, model, undefined, signal);
    return result.trim();
};

export const translateStory = async (
    story: string, 
    targetLanguage: 'Thai' | 'English', 
    model: ReasoningModelKey = 'gemini-3.8-flash',
    signal?: AbortSignal
): Promise<string> => {
    const prompt = `Translate this into ${targetLanguage}:\n${story}`;
    const result = await executeTextTask('translateStory', prompt, model, undefined, signal);
    return result.trim();
};

const RANDOM_DHARMA_HISTORY_KEY = 'ai_story_random_dharma_history_v1';
const RANDOM_DHARMA_LAST_CATEGORIES_KEY = 'ai_story_random_dharma_categories_v1';
const RANDOM_NEWS_HISTORY_KEY = 'ai_story_random_news_history_v1';
const RANDOM_NEWS_LAST_CATEGORIES_KEY = 'ai_story_random_news_categories_v1';
const MAX_RANDOM_HISTORY = 25;
const MAX_RECENT_CATEGORIES = 10;

const DHARMA_CATEGORIES = [
    'อิทธิบาท ๔ และความเพียรในการสร้างชีวิต',
    'พรหมวิหาร ๔ (เมตตา กรุณา มุทิตา อุเบกขา)',
    'นิทานชาดกและอุปมาเปรียบเทียบที่ไม่ค่อยถูกหยิบยก',
    'ขันติ ความอดทน และการรับมือคำนินทาหรือความไม่พอใจ',
    'สันโดษ ความพอดี และความสงบใจในชีวิตประจำวัน',
    'กัลยาณมิตร การคบคน และการเลือกสังคมที่เกื้อกูล',
    'สติ การรู้เท่าทันอารมณ์ และการจัดการความโกรธ',
    'ไตรลักษณ์ ความไม่เที่ยง และการปล่อยวางสิ่งที่ควบคุมไม่ได้',
    'ความกตัญญู การดูแลครอบครัว และผู้มีพระคุณ',
    'วจีสุจริต ศิลปะแห่งคำพูด และการสื่อสารอย่างอ่อนโยน',
    'อัปปมาทะ ความไม่ประมาท และคุณค่าของเวลาปัจจุบัน',
    'ทาน การให้ และการแบ่งปันด้วยจิตใจบริสุทธิ์',
    'โยนิโสมนสิการ การคิดอย่างแยบคาย และการใช้ปัญญา',
    'คาถาธรรมบทว่าด้วยการฝึกใจและชนะใจตนเอง',
    'ฆราวาสธรรมและหลักการใช้ชีวิตคู่หรือครองเรือน',
    'พระสูตรสั้นๆ ว่าด้วยการปลอบใจและดับความโศกเศร้า',
    'มงคลชีวิตและหลักการสร้างความเจริญอย่างยั่งยืน',
    'เรื่องกรรม การกระทำในปัจจุบัน และโอกาสในการเริ่มต้นใหม่'
];

const DHARMA_ANGLES = [
    'ใช้อุปมาเปรียบเทียบจากธรรมชาติหรือสิ่งใกล้ตัวให้เห็นภาพชัดเจน',
    'เล่าเรื่องสั้นจากชาดกหรือพุทธกาลแล้วขมวดเป็นข้อคิดจับใจ',
    'เชื่อมโยงกับความเหนื่อยล้าและความเครียดของคนยุคปัจจุบัน',
    'สื่อสารแบบคำปลอบโยนอ่อนโยนสำหรับวันที่ท้อแท้หรือหมดแรงใจ',
    'เน้นข้อคิดเรื่องความสัมพันธ์ การให้อภัย และการอยู่ร่วมกับผู้อื่น',
    'เน้นการปลุกพลังใจให้เห็นคุณค่าในตนเองและก้าวต่อไปอย่างมีสติ',
    'ชวนมองความจริงของโลกให้ใจเบาลงและวางความกังวลลงได้',
    'เหมาะเป็นข้อคิดเตือนใจสำหรับคนทำงานหรือผู้ที่กำลังตัดสินใจเรื่องสำคัญ'
];

const NEWS_CATEGORIES = [
    'ค่าครองชีพ ราคาอาหาร และเงินในกระเป๋า',
    'ภัยออนไลน์ มิจฉาชีพ และความปลอดภัยไซเบอร์',
    'สภาพภูมิอากาศ ภัยธรรมชาติ และฝุ่น PM2.5',
    'สุขภาพ โรคใกล้ตัว และการดูแลสุขภาพจิต',
    'เทคโนโลยี AI และผลกระทบต่อตลาดแรงงาน',
    'การคมนาคม รถสาธารณะ และปัญหาการเดินทาง',
    'การศึกษา ทักษะอนาคต และชีวิตวัยเรียน/วัยรุ่น',
    'พลังงาน ค่าไฟ ราคาน้ำมัน และพลังงานสะอาด',
    'เกษตรกรรม ราคาพืชผล และวิถีชุมชนต่างจังหวัด',
    'ธุรกิจรายย่อย SME ร้านค้าท้องถิ่น และอีคอมเมิร์ซ',
    'สังคมสูงวัย การดูแลครอบครัว และสวัสดิการ',
    'กฎหมายใหม่ นโยบายรัฐ และสิทธิผู้บริโภค',
    'การท่องเที่ยว เมืองรอง และพฤติกรรมนักเดินทาง',
    'ที่อยู่อาศัย ราคาบ้าน ค่าเช่า และชีวิตคนรุ่นใหม่',
    'พฤติกรรมโซเชียลมีเดีย และประเด็นสังคมที่คนกำลังถกเถียง',
    'ความมั่นคงทางอาหาร ขยะพลาสติก และสิ่งแวดล้อมรอบตัว',
    'สถานการณ์ต่างประเทศหรืออาเซียนที่ส่งผลกระทบต่อคนไทย',
    'นวัตกรรมเพื่อสังคม ความปลอดภัยสาธารณะ หรือเรื่องราวสร้างแรงบันดาลใจในชุมชน'
];

const NEWS_ANGLES = [
    'มุมมองคนทำงานและมนุษย์เงินเดือนในเมืองใหญ่',
    'มุมมองครอบครัว พ่อแม่ และความต่างระหว่างวัย',
    'มุมมองผู้บริโภคและข้อควรระวังใกล้ตัวที่หลายคนมองข้าม',
    'มุมมองชาวบ้าน ชุมชน หรือผู้คนในต่างจังหวัด',
    'มุมมองเจ้าของร้านค้ารายย่อยและผู้ประกอบการตัวเล็ก',
    'มุมมองการปรับตัวและทางออกใหม่ๆ ที่กำลังเกิดขึ้น',
    'มุมมองความเหลื่อมล้ำและการเปลี่ยนแปลงวิถีชีวิตในสังคม',
    'มุมมองเชื่อมโยงระหว่างเทรนด์โลกกับสิ่งที่กระทบไทยโดยตรง'
];

const readStoredList = (key: string): string[] => {
    if (typeof window === 'undefined') return [];
    try {
        const raw = window.localStorage.getItem(key);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : [];
    } catch {
        return [];
    }
};

const writeStoredList = (key: string, items: string[]): void => {
    if (typeof window === 'undefined') return;
    try {
        window.localStorage.setItem(key, JSON.stringify(items));
    } catch {
        // Ignore storage quota or privacy-mode errors
    }
};

const pickFreshCategory = (categories: string[], storageKey: string): string => {
    const recentCategories = readStoredList(storageKey);
    const available = categories.filter(cat => !recentCategories.includes(cat));
    const pool = available.length > 0 ? available : categories;
    const selected = pool[Math.floor(Math.random() * pool.length)];
    const updated = [selected, ...recentCategories.filter(cat => cat !== selected)].slice(0, MAX_RECENT_CATEGORIES);
    writeStoredList(storageKey, updated);
    return selected;
};

const getRandomVarietyContext = () => {
    const todayThai = new Intl.DateTimeFormat('th-TH', {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
        timeZone: 'Asia/Bangkok'
    }).format(new Date());
    const varietyCode = `${Date.now().toString(36)}-${Math.floor(1000 + Math.random() * 9000)}`;
    return { todayThai, varietyCode };
};

const saveRandomHistory = (storageKey: string, existingHistory: string[], content: string): void => {
    const snippet = content.replace(/\s+/g, ' ').slice(0, 140);
    const updatedHistory = [snippet, ...existingHistory.filter(item => item !== snippet)].slice(0, MAX_RANDOM_HISTORY);
    writeStoredList(storageKey, updatedHistory);
};

export const generateRandomDharma = async (
    model: ReasoningModelKey = 'gemini-3.8-flash',
    signal?: AbortSignal
): Promise<string> => {
    const selectedCategory = pickFreshCategory(DHARMA_CATEGORIES, RANDOM_DHARMA_LAST_CATEGORIES_KEY);
    const selectedAngle = DHARMA_ANGLES[Math.floor(Math.random() * DHARMA_ANGLES.length)];
    const recentHistory = readStoredList(RANDOM_DHARMA_HISTORY_KEY);
    const { todayThai, varietyCode } = getRandomVarietyContext();

    const historyExclusionBlock = recentHistory.length > 0
        ? `\n\nห้ามสุ่มซ้ำหรือใช้คำสอน พระสูตร ชาดก หรืออุปมาที่เหมือนหรือใกล้เคียงกับเรื่องที่เคยสุ่มไปแล้วด้านล่างนี้โดยเด็ดขาด (ต้องเป็นคนละเรื่อง/คนละบทคำสอนอย่างชัดเจน):\n${recentHistory.map((item, idx) => `${idx + 1}. ${item}`).join('\n')}`
        : '';

    const prompt = `คุณคือผู้เชี่ยวชาญในพระไตรปิฎก มีความรู้ความเข้าใจในพระพุทธศาสนาอย่างลึกซึ้ง

บริบทการสุ่มรอบนี้ (วันที่ ${todayThai} | รหัสความหลากหลาย: ${varietyCode}):
- หมวดหมู่คำสอนบังคับสำหรับรอบนี้: "${selectedCategory}"
- แนวทางการนำเสนอ: "${selectedAngle}"

โปรดสุ่มเลือกคำสอน ธรรมบทสั้นๆ พระสูตร หรือชาดกจากพระไตรปิฎกที่แปลกใหม่ ไม่จำเจ และตรงกับหมวดหมู่ที่กำหนดไว้ด้านบนมา 1 เรื่อง โดยหลีกเลี่ยงพุทธพจน์ยอดนิยมที่มักถูกยกมาซ้ำบ่อยที่สุด${historyExclusionBlock}

ให้อธิบายหลักธรรมคำสอนหรือสรุปเรื่องราวนั้นให้ออกมางดงาม ซาบซึ้ง เข้าใจง่าย และมีพลัง โดยเขียนเป็นข้อความภาษาไทยความยาวประมาณ 2-4 ประโยค

ข้อสำคัญ:
- ตอบเฉพาะข้อความเนื้อหาธรรมะ/คำสอนที่สุ่มได้นั้นโดยตรงทันที
- ไม่ต้องมีคำเกริ่นนำ (เช่น "นี่คือคำสอน..." หรือ "คำสอนที่สุ่มได้คือ...")
- ไม่ต้องมีสัญลักษณ์พิเศษ, markdown backticks, หัวข้อ หรือคำอธิบายเพิ่มเติมใดๆ นอกเหนือจากตัวเนื้อหาธรรมะที่งดงามนั้น`;

    const result = await executeTextTask('generateRandomDharma', prompt, model, undefined, signal);
    const trimmed = result.trim();

    if (trimmed && !signal?.aborted) {
        saveRandomHistory(RANDOM_DHARMA_HISTORY_KEY, recentHistory, trimmed);
    }

    return trimmed;
};

export const generateRandomNews = async (
    model: ReasoningModelKey = 'gemini-3.8-flash',
    signal?: AbortSignal
): Promise<string> => {
    const selectedCategory = pickFreshCategory(NEWS_CATEGORIES, RANDOM_NEWS_LAST_CATEGORIES_KEY);
    const selectedAngle = NEWS_ANGLES[Math.floor(Math.random() * NEWS_ANGLES.length)];
    const recentHistory = readStoredList(RANDOM_NEWS_HISTORY_KEY);
    const { todayThai, varietyCode } = getRandomVarietyContext();

    const historyExclusionBlock = recentHistory.length > 0
        ? `\n\nห้ามสุ่มซ้ำหรือนำประเด็น เหตุการณ์ หรือโครงเรื่องที่คล้ายกับข่าวที่เคยสุ่มไปแล้วด้านล่างนี้มาใช้โดยเด็ดขาด (ต้องเป็นเรื่องใหม่คนละประเด็นอย่างชัดเจน):\n${recentHistory.map((item, idx) => `${idx + 1}. ${item}`).join('\n')}`
        : '';

    const prompt = `คุณคือผู้รอบรู้ในข่าวสารและสถานการณ์ปัจจุบันทั้งในประเทศไทยและรอบโลก มีความเข้าอกเข้าใจในประเด็นที่คนไทยกำลังให้ความสนใจ มีอารมณ์ร่วม หรือได้รับผลกระทบในชีวิตประจำวันอย่างแท้จริง

บริบทการสุ่มรอบนี้ (วันที่ ${todayThai} | รหัสความหลากหลาย: ${varietyCode}):
- หมวดหมู่บังคับสำหรับรอบนี้: "${selectedCategory}"
- มุมมองการเล่าเรื่อง: "${selectedAngle}"

โปรดสุ่มเลือกหรือจำลองประเด็นข่าวที่สดใหม่ แปลกใหม่ ไม่จำเจ และตรงกับหมวดหมู่และมุมมองที่กำหนดไว้ด้านบนมา 1 เรื่อง โดยหลีกเลี่ยงพล็อตหรือหัวข้อซ้ำซากเดิมๆ ที่มักถูกพูดถึงบ่อยที่สุด${historyExclusionBlock}

สรุปเนื้อหาข่าวเรื่องนั้นให้เป็นย่อหน้าที่น่าอ่าน กระชับ เข้าถึงความรู้สึกจริง ทรงพลัง และเข้าใจง่าย โดยเขียนเป็นภาษาไทยความยาวประมาณ 2-4 ประโยค

ข้อสำคัญ:
- ตอบเฉพาะส่วนเนื้อข่าวสรุปโดยตรงทันที
- ไม่ต้องมีคำเกริ่นนำ (เช่น "นี่คือข่าวที่สุ่มได้..." หรือ "รายงานข่าวด่วนวันนี้...")
- ไม่ต้องมีเครื่องหมายคำพูดพิเศษ, markdown backticks, หรือสัญลักษณ์ประดับเพิ่มเติมใดๆ ทั้งสิ้น`;

    const result = await executeTextTask('generateRandomNews', prompt, model, undefined, signal);
    const trimmed = result.trim();

    if (trimmed && !signal?.aborted) {
        saveRandomHistory(RANDOM_NEWS_HISTORY_KEY, recentHistory, trimmed);
    }

    return trimmed;
};

export const generateDesignFromStory = async (
    story: string, 
    styleName: string, 
    model: ReasoningModelKey = 'gemini-3.8-flash',
    signal?: AbortSignal
): Promise<string> => {
    const prompt = `You are an expert prompt engineer. Create a single, perfect, and complete text-to-image prompt based on this story in ${styleName} style, optimized specifically for image generation with Google Gemini / Imagen. Do NOT offer choices, options, intros, explanation, or markdown backticks/blocks. Output exactly one highly optimized option directly.\nStory: ${story}`;
    const result = await executeTextTask('generateDesignFromStory', prompt, model, undefined, signal);
    return result.trim();
};

/**
 * Utility to test API Key validity directly
 */
export const testGeminiApiKey = async (apiKey: string): Promise<{ valid: boolean; message: string; modelUsed?: string }> => {
    if (!apiKey || apiKey.trim().length < 10) {
        return { valid: false, message: 'API key is too short or empty.' };
    }

    try {
        const ai = new GoogleGenAI({ apiKey: apiKey.trim() });
        const res = await ai.models.generateContent({
            model: 'gemini-3.6-flash',
            contents: 'ping'
        });
        if (res.text) {
            return { valid: true, message: 'API Key is verified and fully operational!', modelUsed: 'gemini-3.6-flash' };
        }
        return { valid: true, message: 'API Key responded successfully.' };
    } catch (err: any) {
        return { valid: false, message: err?.message || 'Verification failed.' };
    }
};
