
export type EventMethodCallData = {
	name: string,
	context: any,
	pars: any[],
	uploadArgs: number[],
}

export type EventError = {
	methodArgs: any[],
	rawResponse: string|object|null,
	error: Error|any|null,
}

export type BatchConfig = {
	sleepTimeout: number,
	maxTimeout: number,
	maxRequests: number,
}

export type RetryConfig = {
	/** How many times a failed request is re-sent after the first attempt (0 = no retry). */
	maxRetries: number,
	/** Delay in ms before a retry; a function gets the retry number (1, 2, ...) - e.g. for exponential backoff. */
	delay: number | ((retry: number) => number),
}

export type RetryEvent = {
	/** Number of the attempt that just failed (1 = the first send). */
	attempt: number,
	/** maxRetries + 1 */
	maxAttempts: number,
	/** Delay in ms before the next attempt. */
	delay: number,
	error: Error|any,
	/** Server response, if any arrived (in batch mode the whole batch response). */
	rawResponse: any,
	/** HTTP status, if available. */
	status: number|null,
	/** Calls that will be (canRetry: would be) re-sent: [srcData] for a single call, the affected items in batch mode. */
	requests: EventMethodCallData[],
	isBatch: boolean,
}

type BatchQueueItem = {
	id: number,
	srcData: EventMethodCallData,
	uploads: Record<string, File>,
	newDataType: (new(data:any)=>any) | null,
	resolve: (value: any) => void,
	reject: (reason: any) => void,
}

export class BaseCL {
	public context : any = {};

	public url : string = "";

	public onPrepareRequest : ((ev: ClCallEvent, data : EventMethodCallData) => any)|null = null;

	public onLoading : ((data : EventMethodCallData) => any)|null = null;

	public onLoaded : ((handle : any, data : any)=>void)|null = null;

	public onError : ((handle : any, ev: EventError)=>void)|null = null;

	/** Retry rules; null = a failed request throws immediately. */
	public retryConfig : RetryConfig|null = null;

	/** Called (and awaited) after a failed attempt that will be retried, before waiting for the next attempt. */
	public onRetry : ((ev: RetryEvent) => void|Promise<void>)|null = null;

	/** Decides whether a failed attempt may be retried; when not set, every failure is retried (while attempts remain). */
	public canRetry : ((ev: RetryEvent) => boolean|Promise<boolean>)|null = null;

    public dataFetcher: (input: RequestInfo | URL, init: RequestInit, ev: ClCallEvent) => Promise<DataFetcherResponse> = this.defaultDataFetcher;

    protected batchMode : boolean = false;

    protected batchConfig : BatchConfig|null = null;

    protected batchQueue : BatchQueueItem[] = [];

    protected batchNextId : number = 1;

    protected batchSleepTimer : ReturnType<typeof setTimeout>|null = null;

    protected batchMaxTimer : ReturnType<typeof setTimeout>|null = null;

    public async defaultDataFetcher(input: RequestInfo | URL, init: RequestInit, ev: ClCallEvent): Promise<DataFetcherResponse>
    {
        const fetchRes = await fetch(input, init);
		const contentType = fetchRes.headers.get("Content-Type") ?? 'text/plain';
        const isBlob = contentType === "octed/stream";

        const res: DataFetcherResponse = {
            isBlob,
            response: isBlob
				? await fetchRes.blob()
				: (contentType === 'application/json' ? await fetchRes.json() : await fetchRes.text()),
			contentType,
			status: fetchRes.status,
			statusText: fetchRes.statusText,
			ok: fetchRes.ok,
        }
		//console.log('fetch res', res);
		return res;
    }

	protected sleep(ms: number) : Promise<void> {
		return new Promise(resolve => setTimeout(resolve, ms));
	}

	protected retryDelay(retry: number) : number {
		const delay = this.retryConfig?.delay ?? 0;
		return typeof delay === 'function' ? delay(retry) : delay;
	}

	protected maxAttempts() : number {
		return Math.max(0, this.retryConfig?.maxRetries ?? 0) + 1;
	}

	// @ts-ignore
	protected buildCallData(methodName : string, args : any) : { srcData: EventMethodCallData, uploads: Record<string, File> } {
		const newArgs= [];
		const uploads: Record<string, File> = {};
		let c = 0;
		let i = 0;
		const uploadArgs = [];
		for (const arg of args) {
			if (arg instanceof File) {
				uploads[c] = arg;
				newArgs.push(c);
				c++;
				uploadArgs.push(i);
			} else if (typeof FileList !== 'undefined' && arg instanceof FileList) {
				const newArg: any[] = [];
				// @ts-ignore
				for (const file of arg) {
					uploads[c] = file;
					newArg.push(c);
					c++;
					uploadArgs.push(i);
				}
				newArgs.push(newArg);
			} else {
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

	protected async sendSingle(srcData: EventMethodCallData, uploads: Record<string, File>, newDataType: (new(data:any)=>any)|null, args: any) : Promise<any> {
		let contentType: string|null;
		let postData: string|FormData;
		if (Object.keys(uploads).length > 0) {
			contentType = null;
			postData = new FormData();
			postData.append('request', JSON.stringify(srcData));
			for (const k in uploads) {
				// @ts-ignore
				postData.append(k, uploads[k]);
			}
		} else {
			contentType = 'application/json';
			postData = JSON.stringify(srcData);
		}

		const ev: ClCallEvent = {
			url: this.url,
			requestInit: {
				method: 'POST',
				body: postData,
				headers: contentType ? { 'Content-Type': contentType } : {},
			}
		}

		if (this.onPrepareRequest) this.onPrepareRequest(ev, srcData);

		let loadingHandle : any = undefined;
		let response : any = undefined;

		if (this.onLoading) loadingHandle = this.onLoading(srcData);
		const eventError: EventError = {
			methodArgs: args,
			rawResponse: null,
			error: null,
		};

		const maxAttempts = this.maxAttempts();

		try {
			for (let attempt = 1; ; attempt++) {
				let status: number|null = null;
				response = undefined;
				try {
					const fetchRes = await this.dataFetcher(ev.url, ev.requestInit, ev);
					status = fetchRes.status ?? null;
					//console.log('fetchRes', fetchRes);
					if (fetchRes.isBlob) {
						return fetchRes.response;
					}
					else
					{
						response = fetchRes.response;

						if (response.status == "ok")
						{
							if (newDataType) response.response = new newDataType(response.response);
							return response.response;
						}
						else
						{
							throw new Error(response.exception);
						}
					}
				} catch (exc: any) {
					if (attempt < maxAttempts) {
						const retryEv: RetryEvent = {
							attempt,
							maxAttempts,
							delay: this.retryDelay(attempt),
							error: exc,
							rawResponse: response ?? null,
							status,
							requests: [srcData],
							isBatch: false,
						};
						if (!this.canRetry || await this.canRetry(retryEv)) {
							if (this.onRetry) await this.onRetry(retryEv);
							await this.sleep(retryEv.delay);
							continue;
						}
					}
					throw exc;
				}
			}
		} catch (exc: any) {
			eventError.error = exc;
			if (this.onError) this.onError(loadingHandle, eventError);
			throw exc;
		} finally {
			if (this.onLoaded) this.onLoaded(loadingHandle, response);
		}
	}

	protected queueBatchCall(srcData: EventMethodCallData, uploads: Record<string, File>, newDataType: (new(data:any)=>any)|null, resolve: (value:any)=>void, reject: (reason:any)=>void) : void {
		const id = this.batchNextId++;
		this.batchQueue.push({ id, srcData, uploads, newDataType, resolve, reject });

		if (this.batchConfig) {
			const config = this.batchConfig;

			if (this.batchSleepTimer) clearTimeout(this.batchSleepTimer);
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
	public useBatch(callback: ((tl: this) => any)|null = null) : any {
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
	public useBatchAuto(config: BatchConfig|null) : this {
		const clone = this.cloneWithEmptyQueue();
		clone.batchMode = config !== null;
		clone.batchConfig = config;
		return clone;
	}

	/**
	 * Returns a clone of this instance with the given retry rules (null = no retry); the original instance
	 * is left unchanged. The clone keeps the batch mode settings but has its own (empty) batch queue.
	 */
	public useRetry(config: RetryConfig|null) : this {
		const clone = this.cloneWithEmptyQueue();
		clone.retryConfig = config;
		return clone;
	}

	protected cloneWithEmptyQueue() : this {
		const clone = Object.assign(Object.create(Object.getPrototypeOf(this)), this) as this;
		clone.batchQueue = [];
		clone.batchNextId = 1;
		clone.batchSleepTimer = null;
		clone.batchMaxTimer = null;
		return clone;
	}

	/** Flushes the current batch queue as a single request. */
	public async send() : Promise<void> {
		if (this.batchSleepTimer) { clearTimeout(this.batchSleepTimer); this.batchSleepTimer = null; }
		if (this.batchMaxTimer) { clearTimeout(this.batchMaxTimer); this.batchMaxTimer = null; }

		const queue = this.batchQueue;
		this.batchQueue = [];
		if (queue.length === 0) return;

		const maxAttempts = this.maxAttempts();
		let pending = queue;

		for (let attempt = 1; pending.length > 0; attempt++) {
			const ev = this.buildBatchRequest(pending);
			let failed: { q: BatchQueueItem, error: any }[] = [];
			let status: number|null = null;
			let rawResponse: any = null;

			try {
				const fetchRes = await this.dataFetcher(ev.url, ev.requestInit, ev);
				status = fetchRes.status ?? null;
				rawResponse = fetchRes.response ?? null;
				const items: any[] = fetchRes.response?.batch ?? [];
				const byId = new Map(items.map((item: any) => [item.id, item]));

				for (const q of pending) {
					const item = byId.get(q.id);
					if (!item) {
						failed.push({ q, error: new Error('Missing response for batch item id ' + q.id) });
					} else if (item.status === "ok") {
						q.resolve(q.newDataType ? new q.newDataType(item.response) : item.response);
					} else {
						failed.push({ q, error: new Error(item.exception) });
					}
				}
			} catch (exc: any) {
				// transport failure - every pending item failed
				failed = pending.map(q => ({ q, error: exc }));
			}

			pending = [];
			if (failed.length === 0) break;

			if (attempt >= maxAttempts) {
				for (const f of failed) f.q.reject(f.error);
				break;
			}

			const delay = this.retryDelay(attempt);
			const makeEvent = (error: any, requests: EventMethodCallData[]) : RetryEvent => ({
				attempt, maxAttempts, delay, error, rawResponse, status, requests, isBatch: true,
			});

			let firstError: any = undefined;
			for (const f of failed) {
				try {
					if (!this.canRetry || await this.canRetry(makeEvent(f.error, [f.q.srcData]))) {
						if (pending.length === 0) firstError = f.error;
						pending.push(f.q);
					} else {
						f.q.reject(f.error);
					}
				} catch (exc: any) {
					f.q.reject(exc);
				}
			}

			if (pending.length > 0) {
				try {
					if (this.onRetry) await this.onRetry(makeEvent(firstError, pending.map(q => q.srcData)));
				} catch (exc: any) {
					for (const q of pending) q.reject(exc);
					break;
				}
				await this.sleep(delay);
			}
		}
	}

	protected buildBatchRequest(items: BatchQueueItem[]) : ClCallEvent {
		const uploads: Record<string, File> = {};
		for (const item of items) {
			for (const k in item.uploads) {
				uploads[`${item.id}_${k}`] = item.uploads[k];
			}
		}

		const batch = items.map(item => ({ id: item.id, ...item.srcData }));

		let contentType: string|null;
		let postData: string|FormData;
		if (Object.keys(uploads).length > 0) {
			contentType = null;
			postData = new FormData();
			postData.append('request', JSON.stringify({ batch }));
			for (const k in uploads) {
				// @ts-ignore
				postData.append(k, uploads[k]);
			}
		} else {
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
	protected async callMethod(methodName : string, args : any/* : IArguments*/, callOpts : CallOpts = { rawResult: false }, newDataType: new(data:any)=>any = null) : Promise<any> {
		const { srcData, uploads } = this.buildCallData(methodName, args);

		if (this.batchMode) {
			return new Promise((resolve, reject) => {
				this.queueBatchCall(srcData, uploads, newDataType, resolve, reject);
			});
		}

		return this.sendSingle(srcData, uploads, newDataType, args);
	}

	constructor(url: string = "") {
		this.url = url;
	}
}

export type CallMethodResponse = {
	response?: any,
	status: "ok"|"failed"|string,
	exception?: {
		Detail: string,
		Message: string
	}|any
}

export type CallOpts = {
	rawResult : boolean
}

export type ClCallEvent = {
	url: string,
	requestInit: RequestInit,
}

export type DataFetcherResponse = {
	ok: boolean,
    response : any,
    isBlob?: boolean,
	status?: number,
	statusText?: string,
	contentType?: string,
}
