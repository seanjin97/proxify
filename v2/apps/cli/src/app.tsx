import React, { useEffect, useState } from "react";
import { Box, Text, useApp, useInput } from "ink";

type Props = {
  name: string | undefined;
};

type SidebarProps = {
  selectedIndex: number;
  setSelectedIndex: React.Dispatch<React.SetStateAction<number>>;
  focused: boolean;
};

type ContentProps = {
  name: string;
  selectedItem: (typeof navItems)[number];
  focused: boolean;
  isDetailOpen: boolean;
  onOpenDetail: () => void;
  onCloseDetail: () => void;
};

const navItems = ["Home", "About", "Settings", "Help"] as const;

const itemDetails: Record<(typeof navItems)[number], string> = {
  Home: "This is the home view. Use it as the main overview area of the dashboard.",
  About:
    "This page explains what this dashboard is for and who it is built for.",
  Settings: "Configure preferences, themes, and other app-level options here.",
  Help: "Quick reference for keyboard shortcuts and navigation hints.",
};

function Sidebar({ selectedIndex, setSelectedIndex, focused }: SidebarProps) {
  useInput((input, key) => {
    if (!focused || input) {
      return;
    }
    if (key.upArrow) {
      setSelectedIndex((index) => Math.max(0, index - 1));
    }
    if (key.downArrow) {
      setSelectedIndex((index) => Math.min(navItems.length - 1, index + 1));
    }
  });
  return (
    <Box borderStyle="single" width={20} flexDirection="column" paddingX={1}>
      <Text bold underline color={focused ? "yellow" : undefined}>
        Navigation
      </Text>
      {navItems.map((item, index) => (
        <Text key={item} color={index === selectedIndex ? "cyan" : undefined}>
          {index === selectedIndex ? "▶" : "•"} {item}
        </Text>
      ))}
    </Box>
  );
}

function Content({
  name,
  selectedItem,
  focused,
  isDetailOpen,
  onOpenDetail,
  onCloseDetail,
}: ContentProps) {
  useInput((input, key) => {
    if (!focused) {
      return;
    }

    if (isDetailOpen) {
      if (input === "x") {
        onCloseDetail();
      }
      return;
    }

    if (key.return) {
      onOpenDetail();
    }
  });

  return (
    <Box borderStyle="single" flexGrow={1} flexDirection="column" paddingX={1}>
      <Text bold underline color={focused ? "yellow" : undefined}>
        {selectedItem}
      </Text>
      <Text dimColor={isDetailOpen}>
        Hello, <Text color={isDetailOpen ? undefined : "green"}>{name}</Text>!
      </Text>
      <Text dimColor>
        {isDetailOpen
          ? "Press x to close the panel"
          : "Press Enter to open details"}
      </Text>
      {isDetailOpen && (
        <Box
          borderStyle="double"
          borderColor="magenta"
          flexDirection="column"
          paddingX={1}
          marginTop={1}
          width="90%"
          alignSelf="center"
        >
          <Text bold color="magenta">
            {selectedItem}
          </Text>
          <Text>{itemDetails[selectedItem]}</Text>
          <Text dimColor>── Press x to close ──</Text>
        </Box>
      )}
    </Box>
  );
}

export default function App({ name = "Stranger" }: Props) {
  const { exit } = useApp();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [focusedPanel, setFocusedPanel] = useState<"sidebar" | "content">(
    "sidebar",
  );
  const [isDetailOpen, setIsDetailOpen] = useState(false);
  const selectedItem = navItems[selectedIndex] ?? navItems[0];

  useEffect(() => {
    setIsDetailOpen(false);
  }, [selectedIndex]);

  useInput((input, key) => {
    if (input === "q" || key.escape) {
      if (isDetailOpen) {
        setIsDetailOpen(false);
        return;
      }
      exit();
    }

    if (!isDetailOpen && key.tab) {
      setFocusedPanel((panel) => (panel === "sidebar" ? "content" : "sidebar"));
    }
  });

  return (
    <Box flexDirection="column">
      <Box borderStyle="single" paddingX={1} justifyContent="space-between">
        <Text bold color="cyan">
          Proxify
        </Text>
        <Text>Tab to switch focus • q to quit</Text>
      </Box>
      <Box flexDirection="row">
        <Sidebar
          selectedIndex={selectedIndex}
          setSelectedIndex={setSelectedIndex}
          focused={focusedPanel === "sidebar" && !isDetailOpen}
        />
        <Content
          name={name}
          selectedItem={selectedItem}
          focused={focusedPanel === "content"}
          isDetailOpen={isDetailOpen}
          onOpenDetail={() => {
            setIsDetailOpen(true);
          }}
          onCloseDetail={() => {
            setIsDetailOpen(false);
          }}
        />
      </Box>
    </Box>
  );
}
