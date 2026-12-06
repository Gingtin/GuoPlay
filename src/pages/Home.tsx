import HomeHallView from "./HomeHallView";
import { useStoreFields } from "../store";
import { Empty } from "../components/ui";
import { ILink } from "../icons";

/* 首页：标准影院选剧大厅 */
export default function Home({ active, bottomInset, wide = false }: { active: boolean; bottomInset: number; wide?: boolean }) {
  const { sourceProfileReady, sourceConfigured, push } = useStoreFields("sourceProfileReady", "sourceConfigured", "push");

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

  return <HomeHallView active={active} bottomInset={bottomInset} wide={wide} />;
}
