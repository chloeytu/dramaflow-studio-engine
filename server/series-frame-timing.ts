/** Match the unchanged bitmap before/after FFmpeg's fps filter. Output PTS is not source PTS. */
export const SERIES_FRAME_TIMING_VERSION = "ffmpeg-source-pts/v1";
type Frame = { index: number; time: number; checksum: string };
export function createSourceFrameTimingCollector(sourceStartSeconds: number) {
  let buffer="";
  const source:Frame[]=[],selected:Frame[]=[];
  const consume=(line:string)=>{
    const match=/Parsed_showinfo_(0|2).*?n:\s*(\d+).*?pts_time:([-\d.]+).*?checksum:([A-Fa-f0-9]+)(?:\s+plane_checksum:\[([^\]]+)\])?/.exec(line);
    if(!match)return;
    const frame={index:Number(match[2]),time:Number(match[3]),checksum:`${match[4]}:${match[5]??""}`};
    if(Number.isFinite(frame.time))(match[1]==="0"?source:selected).push(frame);
  };
  return {
    write(chunk:string) { buffer+=chunk;let at:number;while((at=buffer.indexOf("\n"))>=0){consume(buffer.slice(0,at));buffer=buffer.slice(at+1);} },
    samples() {
      if(buffer){consume(buffer);buffer="";}
      return selected.map(frame=>{
        const matches=source.filter(candidate=>candidate.checksum===frame.checksum);
        if(!matches.length)throw new Error(`抽样帧${frame.index+1}未能关联真实源时间，不能伪造时间码`);
        // Identical static frames can legitimately exist at several source timestamps. Keep that uncertainty.
        const closest=matches.reduce((a,b)=>Math.abs(a.time-frame.time)<=Math.abs(b.time-frame.time)?a:b);
        const candidates=matches.map(candidate=>sourceStartSeconds+candidate.time);
        return {index:frame.index+1,timeSeconds:sourceStartSeconds+closest.time,nominalTimeSeconds:sourceStartSeconds+frame.time,
          sourceTimeCandidates:candidates,timeUncertaintySeconds:Math.max(...candidates)-Math.min(...candidates),pixelChecksum:frame.checksum};
      });
    },
  };
}
