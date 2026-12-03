"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.BaseCL = void 0;
class BaseCL {
    defaultDataFetcher(input, init, ev) {
        return __awaiter(this, void 0, void 0, function* () {
            var _a;
            const fetchRes = yield fetch(input, init);
            const contentType = (_a = fetchRes.headers.get("Content-Type")) !== null && _a !== void 0 ? _a : 'text/plain';
            const isBlob = contentType === "octed/stream";
            const res = {
                isBlob,
                response: isBlob
                    ? yield fetchRes.blob()
                    : (contentType === 'application/json' ? yield fetchRes.json() : yield fetchRes.text()),
                contentType,
                status: fetchRes.status,
                statusText: fetchRes.statusText,
                ok: fetchRes.ok,
            };
            //console.log('fetch res', res);
            return res;
        });
    }
    sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
    retryDelay(retry) {
        var _a;
        var _b;
        const delay = (_b = (_a = this.retryConfig) === null || _a === void 0 ? void 0 : _a.delay) !== null && _b !== void 0 ? _b : 0;
        return typeof delay === 'function' ? delay(retry) : delay;
    }
    maxAttempts() {
        var _a;
        var _b;
        return Math.max(0, (_b = (_a = this.retryConfig) === null || _a === void 0 ? void 0 : _a.maxRetries) !== null && _b !== void 0 ? _b : 0) + 1;
    }
    // @ts-ignore
    buildCallData(methodName, args) {
        const newArgs = [];
        const uploads = {};
        let c = 0;
        let i = 0;
        const uploadArgs = [];
        for (const arg of args) {
            if (arg instanceof File) {
                uploads[c] = arg;
                newArgs.push(c);
                c++;
                uploadArgs.push(i);
            }
            else if (typeof FileList !== 'undefined' && arg instanceof FileList) {
                const newArg = [];
                // @ts-ignore
                for (const file of arg) {
                    uploads[c] = file;
                    newArg.push(c);
                    c++;
                    uploadArgs.push(i);
                }
                newArgs.push(newArg);
            }
            else {
                newArgs.push(arg);
            }
            i++;
        }
        return {
            srcData: {
                name: methodName,
                context: this.context,
                pars: newArgs,
                uploadArgs,
            },
            uploads,
        };
    }
    sendSingle(srcData, uploads, newDataType, args) {
        return __awaiter(this, void 0, void 0, function* () {
            var _a;
            let contentType;
            let postData;
            if (Object.keys(uploads).length > 0) {
                contentType = null;
                postData = new FormData();
                postData.append('request', JSON.stringify(srcData));
                for (const k in uploads) {
                    // @ts-ignore
                    postData.append(k, uploads[k]);
                }
            }
            else {
                contentType = 'application/json';
                postData = JSON.stringify(srcData);
            }
            const ev = {
                url: this.url,
                requestInit: {
                    method: 'POST',
                    body: postData,
                    headers: contentType ? { 'Content-Type': contentType } : {},
                }
            };
            if (this.onPrepareRequest)
                this.onPrepareRequest(ev, srcData);
            let loadingHandle = undefined;
            let response = undefined;
            if (this.onLoading)
                loadingHandle = this.onLoading(srcData);
            const eventError = {
                methodArgs: args,
                rawResponse: null,
                error: null,
            };
            const maxAttempts = this.maxAttempts();
            try {
                for (let attempt = 1;; attempt++) {
                    let status = null;
                    response = undefined;
                    try {
                        const fetchRes = yield this.dataFetcher(ev.url, ev.requestInit, ev);
                        status = (_a = fetchRes.status) !== null && _a !== void 0 ? _a : null;
                        //console.log('fetchRes', fetchRes);
                        if (fetchRes.isBlob) {
                            return fetchRes.response;
                        }
                        else {
                            response = fetchRes.response;
                            if (response.status == "ok") {
                                if (newDataType)
                                    response.response = new newDataType(response.response);
                                return response.response;
                            }
                            else {
                                throw new Error(response.exception);
                            }
                        }
                    }
                    catch (exc) {
                        if (attempt < maxAttempts) {
                            const retryEv = {
                                attempt,
                                maxAttempts,
                                delay: this.retryDelay(attempt),
                                error: exc,
                                rawResponse: response !== null && response !== void 0 ? response : null,
                                status,
                                requests: [srcData],
                                isBatch: false,
                            };
                            if (!this.canRetry || (yield this.canRetry(retryEv))) {
                                if (this.onRetry)
                                    yield this.onRetry(retryEv);
                                yield this.sleep(retryEv.delay);
                                continue;
                            }
                        }
                        throw exc;
                    }
                }
            }
            catch (exc) {
                eventError.error = exc;
                if (this.onError)
                    this.onError(loadingHandle, eventError);
                throw exc;
            }
            finally {
                if (this.onLoaded)
                    this.onLoaded(loadingHandle, response);
            }
        });
    }
    queueBatchCall(srcData, uploads, newDataType, resolve, reject) {
        const id = this.batchNextId++;
        this.batchQueue.push({ id, srcData, uploads, newDataType, resolve, reject });
        if (this.batchConfig) {
            const config = this.batchConfig;
            if (this.batchSleepTimer)
                clearTimeout(this.batchSleepTimer);
            this.batchSleepTimer = setTimeout(() => this.send(), config.sleepTimeout);
            if (this.batchQueue.length === 1) {
                this.batchMaxTimer = setTimeout(() => this.send(), config.maxTimeout);
            }
            if (this.batchQueue.length >= config.maxRequests) {
                this.send();
            }
        }
    }
    /**
     * Turns on batch mode. With a callback, runs it, sends the queued batch and returns the callback's
     * return value (typically an array of the still-pending call promises, for Promise.all). Without a
     * callback, just enables batch mode and returns this - the caller must call .send() themselves.
     */
    useBatch(callback = null) {
        this.batchMode = true;
        this.batchConfig = null;
        if (callback) {
            const result = callback(this);
            this.send();
            return result;
        }
        return this;
    }
    /**
     * Returns a clone of this instance with batch mode on and auto-flush governed by config
     * (sleepTimeout/maxTimeout/maxRequests). Passing null returns a clone with batching off.
     */
    useBatchAuto(config) {
        const clone = this.cloneWithEmptyQueue();
        clone.batchMode = config !== null;
        clone.batchConfig = config;
        return clone;
    }
    /**
     * Returns a clone of this instance with the given retry rules (null = no retry); the original instance
     * is left unchanged. The clone keeps the batch mode settings but has its own (empty) batch queue.
     */
    useRetry(config) {
        const clone = this.cloneWithEmptyQueue();
        clone.retryConfig = config;
        return clone;
    }
    cloneWithEmptyQueue() {
        const clone = Object.assign(Object.create(Object.getPrototypeOf(this)), this);
        clone.batchQueue = [];
        clone.batchNextId = 1;
        clone.batchSleepTimer = null;
        clone.batchMaxTimer = null;
        return clone;
    }
    /** Flushes the current batch queue as a single request. */
    send() {
        return __awaiter(this, void 0, void 0, function* () {
            var _a;
            var _b, _c, _d;
            if (this.batchSleepTimer) {
                clearTimeout(this.batchSleepTimer);
                this.batchSleepTimer = null;
            }
            if (this.batchMaxTimer) {
                clearTimeout(this.batchMaxTimer);
                this.batchMaxTimer = null;
            }
            const queue = this.batchQueue;
            this.batchQueue = [];
            if (queue.length === 0)
                return;
            const maxAttempts = this.maxAttempts();
            let pending = queue;
            for (let attempt = 1; pending.length > 0; attempt++) {
                const ev = this.buildBatchRequest(pending);
                let failed = [];
                let status = null;
                let rawResponse = null;
                try {
                    const fetchRes = yield this.dataFetcher(ev.url, ev.requestInit, ev);
                    status = (_b = fetchRes.status) !== null && _b !== void 0 ? _b : null;
                    rawResponse = (_c = fetchRes.response) !== null && _c !== void 0 ? _c : null;
                    const items = (_d = (_a = fetchRes.response) === null || _a === void 0 ? void 0 : _a.batch) !== null && _d !== void 0 ? _d : [];
                    const byId = new Map(items.map((item) => [item.id, item]));
                    for (const q of pending) {
                        const item = byId.get(q.id);
                        if (!item) {
                            failed.push({ q, error: new Error('Missing response for batch item id ' + q.id) });
                        }
                        else if (item.status === "ok") {
                            q.resolve(q.newDataType ? new q.newDataType(item.response) : item.response);
                        }
                        else {
                            failed.push({ q, error: new Error(item.exception) });
                        }
                    }
                }
                catch (exc) {
                    // transport failure - every pending item failed
                    failed = pending.map(q => ({ q, error: exc }));
                }
                pending = [];
                if (failed.length === 0)
                    break;
                if (attempt >= maxAttempts) {
                    for (const f of failed)
                        f.q.reject(f.error);
                    break;
                }
                const delay = this.retryDelay(attempt);
                const makeEvent = (error, requests) => ({
                    attempt, maxAttempts, delay, error, rawResponse, status, requests, isBatch: true,
                });
                let firstError = undefined;
                for (const f of failed) {
                    try {
                        if (!this.canRetry || (yield this.canRetry(makeEvent(f.error, [f.q.srcData])))) {
                            if (pending.length === 0)
                                firstError = f.error;
                            pending.push(f.q);
                        }
                        else {
                            f.q.reject(f.error);
                        }
                    }
                    catch (exc) {
                        f.q.reject(exc);
                    }
                }
                if (pending.length > 0) {
                    try {
                        if (this.onRetry)
                            yield this.onRetry(makeEvent(firstError, pending.map(q => q.srcData)));
                    }
                    catch (exc) {
                        for (const q of pending)
                            q.reject(exc);
                        break;
                    }
                    yield this.sleep(delay);
                }
            }
        });
    }
    buildBatchRequest(items) {
        const uploads = {};
        for (const item of items) {
            for (const k in item.uploads) {
                uploads[`${item.id}_${k}`] = item.uploads[k];
            }
        }
        const batch = items.map(item => (Object.assign({ id: item.id }, item.srcData)));
        let contentType;
        let postData;
        if (Object.keys(uploads).length > 0) {
            contentType = null;
            postData = new FormData();
            postData.append('request', JSON.stringify({ batch }));
            for (const k in uploads) {
                // @ts-ignore
                postData.append(k, uploads[k]);
            }
        }
        else {
            contentType = 'application/json';
            postData = JSON.stringify({ batch });
        }
        return {
            url: this.url,
            requestInit: {
                method: 'POST',
                body: postData,
                headers: contentType ? { 'Content-Type': contentType } : {},
            }
        };
    }
    // @ts-ignore
    callMethod(methodName_1, args_1) {
        return __awaiter(this, arguments, void 0, function* (methodName, args /* : IArguments*/, callOpts = { rawResult: false }, newDataType = null) {
            const { srcData, uploads } = this.buildCallData(methodName, args);
            if (this.batchMode) {
                return new Promise((resolve, reject) => {
                    this.queueBatchCall(srcData, uploads, newDataType, resolve, reject);
                });
            }
            return this.sendSingle(srcData, uploads, newDataType, args);
        });
    }
    constructor(url = "") {
        this.context = {};
        this.url = "";
        this.onPrepareRequest = null;
        this.onLoading = null;
        this.onLoaded = null;
        this.onError = null;
        /** Retry rules; null = a failed request throws immediately. */
        this.retryConfig = null;
        /** Called (and awaited) after a failed attempt that will be retried, before waiting for the next attempt. */
        this.onRetry = null;
        /** Decides whether a failed attempt may be retried; when not set, every failure is retried (while attempts remain). */
        this.canRetry = null;
        this.dataFetcher = this.defaultDataFetcher;
        this.batchMode = false;
        this.batchConfig = null;
        this.batchQueue = [];
        this.batchNextId = 1;
        this.batchSleepTimer = null;
        this.batchMaxTimer = null;
        this.url = url;
    }
}
exports.BaseCL = BaseCL;
