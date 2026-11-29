import HomeFeedView from "./HomeFeedView";
import HomeHallView from "./HomeHallView";
import { useStoreFields } from "../store";
import { Empty } from "../components/ui";
import { ILink } from "../icons";

/* =========================================================================
   首页（双模分流壳）：
   1. 海报大厅（HomeHallView）：继续观看横幅 + 分类快捷筛选 + 今日热播TOP横滑 + 瀑布流 + 一键换一批
   2. 全屏沉浸（HomeFeedView）：上下滑全屏切剧，自带【换一批】与【切回大厅】浮钮
   独立子组件渲染避免条件切换触发 React Hooks 调用顺序异常。
   ========================================================================= */
export default function Home({ active, bottomInset, wide = false }: { active: boolean; bottomInset: number; wide?: boolean }) {
  const { homeMode, sourceProfileReady, sourceConfigured, push } = useStoreFields("homeMode", "sourceProfileReady", "sourceConfigured", "push");

  if (sourceProfileReady && !sourceConfigured) {
    return (
      <div className="absolute inset-0 bg-bg">
        <Empty
          icon={<ILink size={24} />}
          title="尚未导入数据源"
          sub="导入本机 source-profile.json 后即可浏览内容；未配置时不会访问任何内置站点。"
          action="导入数据源"
          onAction={() => push({ kind: "settings" })}
        />
      </div>
    );
  }

  if (homeMode === "feed") {
    return <HomeFeedView active={active} bottomInset={bottomInset} />;
  }
  return <HomeHallView active={active} bottomInset={bottomInset} wide={wide} />;
}
