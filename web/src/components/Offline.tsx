import { Button, Space } from 'antd';
import PageResult from './PageResult';
import { desktopBridge } from '../lib/desktop';

/**
 * 连不上服务时的那一屏。
 *
 * **它跟「库里没有这个词」必须是两屏。** 原来所有失败都走同一个空状态，于是服务一停，
 * 每个词条页都说「库里还没有这个词」，还请你回首页去建——而首页同样连不上。
 * 一个本地工具最常见的故障（启动的那个窗口被关掉了），界面给的是一条走不通的路。
 *
 * 这里给的是**真的能走通的那一步**。两个运行时的下一步不一样：
 *   · 浏览器模式：重新双击启动那个文件。三个系统的文件名都列出来，因为这一屏出现时
 *     用户多半正手足无措，让他再去翻文档找自己该点哪个，等于把他推开。
 *   · 桌面版：**安装目录里没有启动器**（服务由主进程自己拉起，见
 *     desktop/src/main.ts 的 bootstrap）。照着浏览器那段去找 启动.cmd，
 *     只会让人在一个空文件夹里翻。桌面版的一步是关掉窗口重开——
 *     服务跟着应用起落。
 *
 * 不说「稍后重试」——等多久都不会自己好，服务不会自己起来。
 */
export default function Offline() {
  const bridge = desktopBridge();
  return (
    <PageResult
      slug="连不上"
      title="连不上正音的服务"
      extra={(
        <Space wrap>
          <Button type="primary" onClick={() => window.location.reload()}>刷新这一页</Button>
          {/* 服务挂掉的时候，数据和笔记正是要找的东西——而且这条通道不经过服务，
              由主进程直接开文件夹，所以它在这一屏上是**真的能用**的。 */}
          {bridge && (
            <Button onClick={() => { void bridge.openDataFolder().catch(() => undefined); }}>
              打开数据文件夹
            </Button>
          )}
        </Space>
      )}
    >
      {bridge ? (
        <>
          {'它多半已经停了。桌面版的服务是随应用一起起来的——关掉这个窗口，重新打开「正音」，它会跟着再起一次。'}
          <br />
          {'数据和笔记都在这台机器上，上面那个「打开数据文件夹」能直接看到。'}
        </>
      ) : (
        <>
          它多半已经停了——启动时弹出的那个窗口关掉，服务就跟着停。
          <br />
          回项目文件夹双击 <b>启动.cmd</b>（Windows）/ <b>启动.command</b>（macOS）/
          {' '}<b>启动.sh</b>（Linux），起来之后刷新这一页。
        </>
      )}
    </PageResult>
  );
}
