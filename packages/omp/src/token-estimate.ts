

export function byteEstimate(text: string): number {
	return (Buffer.byteLength(text, "utf-8") + 3) >> 2;
}


export function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf-8");
}
